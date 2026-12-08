import { createClient } from "@supabase/supabase-js";
import type { Session, User } from "@supabase/supabase-js";
import {
  AUTH_CALLBACK_TIMEOUT_MS,
  createAuthCallbackServer,
  EMAIL_AUTH_CALLBACK_TIMEOUT_MS,
  parsePastedCallback,
} from "./auth-callback";
import type { AuthCallbackServer } from "./auth-callback";
import { createEmailSignInLink } from "./email-link";
import { createHandOff, handOffIdFrom, pollHandOff } from "./hand-off";
import type { HandOffResult, PollHandOffOptions } from "./hand-off";
import { loginMethodLabel, watchStdinLines } from "./login-provider";
import type { ResolvedLogin, OAuthProvider } from "./login-provider";
import {
  PENDING_LOGIN_TTL_MS,
  PendingLoginError,
  pastedAddressMismatch,
  pendingLoginPath,
  readPendingLogin,
  removePendingLogin,
  writePendingLogin,
} from "./pending-login";
import type { PendingLogin } from "./pending-login";
import {
  canOpenBrowser,
  isRemoteCliSession,
  openBrowser,
  readTextFileIfExists,
  removeFileIfExists,
  writeTextFile,
} from "./runtime";
import type { AuthenticatedUser, SupabaseAuthConfig } from "./types";

export type { AuthenticatedUser, LoginMethod, OAuthProvider, SupabaseAuthConfig } from "./types";
export {
  extractLoginFromArgv,
  extractLoginProviderFromArgv,
  loginMethodLabel,
  oauthProviderLabel,
  parseOAuthProvider,
  promptForLoginMethod,
  promptForOAuthProvider,
  resolveLogin,
  resolveLoginProvider,
  stdinClosedError,
  watchStdinLines,
  type ResolvedLogin,
} from "./login-provider";
export {
  AUTH_CALLBACK_TIMEOUT_MS,
  DEFAULT_REMOTE_AUTH_CALLBACK_PORT,
  EMAIL_AUTH_CALLBACK_TIMEOUT_MS,
  createAuthCallbackServer,
  parsePastedCallback,
  type PastedCallback,
} from "./auth-callback";
export {
  HAND_OFF_CALLBACK_URL,
  HAND_OFF_PICKUP_URL,
  createHandOff,
  handOffIdFrom,
  pollHandOff,
  type HandOff,
  type HandOffResult,
} from "./hand-off";
export {
  canOpenBrowser,
  isRemoteCliSession,
  openBrowser,
  resolveAuthCallbackPort,
} from "./runtime";
export {
  PENDING_LOGIN_FILE,
  PENDING_LOGIN_TTL_MS,
  PendingLoginError,
  parsePendingLogin,
  pastedAddressMismatch,
  pendingLoginPath,
  readPendingLogin,
  type PendingLogin,
  type PendingLoginErrorCode,
} from "./pending-login";

export const DEFAULT_SUPABASE_URL = "https://robbzuhuqcgpfevaorux.supabase.co";
export const DEFAULT_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_E31lRt1Z8hq3XuJIutiB3g_Y2sSEc5D";

interface StoredSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  user: {
    id: string;
    email: string | null;
    createdAt: string | null;
  };
}

/**
 * Build a {@link SupabaseAuthConfig} using the shared devintern Supabase project defaults.
 *
 * @param sessionFilePath - Absolute path where the CLI session JSON is stored.
 * @returns Supabase auth config with default URL, publishable key, and session path.
 */
export function createDefaultSupabaseAuthConfig(sessionFilePath: string): SupabaseAuthConfig {
  return {
    url: DEFAULT_SUPABASE_URL,
    publishableKey: DEFAULT_SUPABASE_PUBLISHABLE_KEY,
    sessionFilePath,
  };
}

/** Create a Supabase client configured for CLI PKCE auth (no persisted browser session). */
function createSupabaseClient(config: SupabaseAuthConfig) {
  return createClient(config.url, config.publishableKey, {
    auth: {
      flowType: "pkce",
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
}

/**
 * Optional hooks for embedding login flows in non-CLI hosts (e.g. Electron).
 *
 * Defaults preserve CLI behavior: system browser + console status messages.
 */
export interface LoginHooks {
  /** Open the sign-in URL (default: system browser). */
  openUrl?: (url: string) => Promise<void>;
  /** Receive human-readable progress messages (default: console.log). */
  onStatus?: (message: string) => void;
  /**
   * Also accept the callback address pasted on stdin, for a browser that
   * cannot reach this host's `127.0.0.1`. Defaults to `true` unless `openUrl`
   * is set (an embedding host owns the browser and has no terminal).
   */
  acceptPastedCallback?: boolean;
  /**
   * Command to sign in later. When set, pressing Enter (or typing `skip`)
   * while waiting for the browser ends the wait with a
   * {@link LoginSkippedError}, so a setup wizard can carry on without
   * sign-in. Reads stdin, so leave it unset in hosts without a terminal.
   */
  skipCommand?: string;
  /** Hand-off endpoints and polling (tests). */
  handOff?: HandOffOverrides;
}

/** Test overrides for the devintern.com sign-in hand-off. */
export interface HandOffOverrides extends Pick<
  PollHandOffOptions,
  "pickupUrl" | "fetchImpl" | "intervalMs"
> {
  /** Page sign-ins land on. */
  callbackUrl?: string;
}

/** Thrown by a login whose wait the user skipped (see {@link LoginHooks.skipCommand}). */
export class LoginSkippedError extends Error {
  constructor(message = "Sign-in skipped.") {
    super(message);
    this.name = "LoginSkippedError";
  }
}

/** True when a login ended because the user skipped it. */
export function isLoginSkipped(error: unknown): boolean {
  return error instanceof Error && error.name === "LoginSkippedError";
}

/** Lines that skip the sign-in wait when {@link LoginHooks.skipCommand} is set. */
function isSkipLine(line: string): boolean {
  const answer = line.trim().toLowerCase();
  return answer === "" || answer === "s" || answer === "skip";
}

/** "3 minutes" for a wait in milliseconds. */
function describeWait(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/**
 * The sign-in address starts at Supabase, DevIntern's sign-in provider, so
 * its host is not devintern.com; say so wherever the address is shown.
 */
const SIGN_IN_LINK_NOTE = "(DevIntern sign-in, hosted by our sign-in provider Supabase)";

/** The email sign-in page is on devintern.com; the emailed link starts at Supabase. */
const EMAIL_LINK_NOTE = "(on devintern.com)";

const PASTE_CALLBACK_HINT = [
  "This terminal continues on its own once you sign in, in a browser on any machine.",
  "If it does not, paste the address the browser ends on here and press Enter.",
].join("\n");

/** Whether a login should read pasted callback addresses from stdin. */
function acceptsPastedCallback(hooks: LoginHooks | undefined): boolean {
  return hooks?.acceptPastedCallback ?? hooks?.openUrl === undefined;
}

/**
 * Feed callback addresses pasted on stdin to the callback server.
 *
 * @returns Stops reading stdin.
 */
function acceptPastedCallbacks(
  callback: AuthCallbackServer,
  onStatus: (message: string) => void,
  options: { acceptPaste: boolean; skipCommand?: string },
): () => void {
  return watchStdinLines((line) => {
    if (options.skipCommand && isSkipLine(line)) {
      callback.cancel(new LoginSkippedError());
      return;
    }
    if (!options.acceptPaste || !line.trim() || callback.submitPastedCallback(line)) return;
    onStatus(
      "That is not the sign-in address. Paste the full address from the browser (it contains `code=`).",
    );
  });
}

/**
 * Start reading stdin during a sign-in wait (pasted callbacks and the skip
 * key), and print the skip hint.
 *
 * @returns Stops reading stdin.
 */
export function watchLoginInput(
  callback: AuthCallbackServer,
  onStatus: (message: string) => void,
  acceptPaste: boolean,
  skipCommand: string | undefined,
): () => void {
  if (!acceptPaste && !skipCommand) return () => {};
  if (skipCommand) {
    onStatus(`Press Enter to skip and sign in later with \`${skipCommand}\`.`);
  }
  return acceptPastedCallbacks(callback, onStatus, { acceptPaste, skipCommand });
}

/** Read and validate the persisted session file, or `null` if missing or corrupt. */
async function readStoredSession(config: SupabaseAuthConfig): Promise<StoredSession | null> {
  const content = await readTextFileIfExists(config.sessionFilePath);
  if (content === null) {
    return null;
  }

  try {
    const parsed = JSON.parse(content) as StoredSession;
    if (!parsed.accessToken || !parsed.refreshToken) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Write session tokens and user metadata to the configured session file path. */
async function writeStoredSession(
  config: SupabaseAuthConfig,
  session: StoredSession,
): Promise<void> {
  await writeTextFile(config.sessionFilePath, JSON.stringify(session, null, 2));
}

/**
 * Persist a Supabase session to disk and return CLI user info.
 *
 * @param config - Supabase auth configuration.
 * @param session - Active Supabase session from OAuth or magic-link exchange.
 * @param user - Authenticated Supabase user record.
 * @returns Normalized authenticated user with access token.
 */
async function persistAuthenticatedSession(
  config: SupabaseAuthConfig,
  session: Session,
  user: User,
): Promise<AuthenticatedUser> {
  await writeStoredSession(config, {
    accessToken: session.access_token,
    refreshToken: session.refresh_token,
    expiresAt: session.expires_at ?? null,
    user: {
      id: user.id,
      email: user.email ?? null,
      createdAt: user.created_at ?? null,
    },
  });

  return {
    id: user.id,
    email: user.email ?? null,
    createdAt: user.created_at ?? null,
    accessToken: session.access_token,
  };
}

/**
 * Exchange a PKCE authorization code for a session and persist it locally.
 *
 * @param config - Supabase auth configuration.
 * @param client - Supabase client used for the sign-in flow.
 * @param code - Authorization code from the local callback server.
 * @returns Authenticated user after session persistence.
 * @throws When the code exchange fails or returns no session.
 */
async function exchangeCodeAndPersist(
  config: SupabaseAuthConfig,
  client: ReturnType<typeof createSupabaseClient>,
  code: string,
): Promise<AuthenticatedUser> {
  const { data: exchanged, error: exchangeError } = await client.auth.exchangeCodeForSession(code);
  if (exchangeError || !exchanged.session || !exchanged.user) {
    throw new Error(exchangeError?.message || "Failed to exchange authorization code for session.");
  }
  return persistAuthenticatedSession(config, exchanged.session, exchanged.user);
}

/**
 * Print the sign-in address when no browser can be opened on this host
 * (SSH/mosh): the person opens it on their laptop or phone, and the hand-off
 * brings the result back here.
 */
function printRemoteLoginHints(
  onStatus: (message: string) => void,
  start: BrowserSignInStart,
  acceptPaste: boolean,
): void {
  onStatus(
    [
      "Remote shell detected (SSH/mosh): open this " +
        `${start.linkName} in a browser on your laptop or phone ${start.linkNote}:`,
      start.url,
      ...(acceptPaste ? ["", PASTE_CALLBACK_HINT] : []),
    ].join("\n"),
  );
}

/** A browser sign-in, started for a given redirect address. */
interface BrowserSignInStart {
  /** Address to open in a browser. */
  url: string;
  /** Client holding the PKCE verifier that redeems the callback code. */
  client: ReturnType<typeof createSupabaseClient>;
  /** "GitHub", "Google", "X", or "email". */
  label: string;
  /** What the address is, for messages ("sign-in link", "email sign-in page"). */
  linkName: string;
  /** Where the address points, shown next to it. */
  linkNote: string;
  /** How long to wait for the callback. */
  timeoutMs: number;
  /** Shown while waiting, before the time limit. */
  waitingText: string;
}

/**
 * Open (or print) a sign-in address, then wait for the browser to land on the
 * local callback or for its address to be pasted, and save the session.
 */
async function loginInBrowser(
  config: SupabaseAuthConfig,
  begin: (redirectTo: string) => Promise<BrowserSignInStart>,
  hooks?: LoginHooks,
): Promise<AuthenticatedUser> {
  const openUrl = hooks?.openUrl ?? openBrowser;
  const onStatus = hooks?.onStatus ?? console.log;
  const acceptPaste = acceptsPastedCallback(hooks);
  const remote = isRemoteCliSession();
  // No browser reaches this server any more (sign-ins land on devintern.com);
  // it only receives pasted addresses and the skip key.
  const callback = await createAuthCallbackServer();
  const handOff = createHandOff(hooks?.handOff?.callbackUrl);
  const stopPolling = new AbortController();

  let stopPaste = () => {};
  try {
    const start = await begin(handOff.redirectTo);
    if (remote) {
      printRemoteLoginHints(onStatus, start, acceptPaste);
    } else if (!hooks?.openUrl && !canOpenBrowser()) {
      // Headless host without SSH: nothing to launch, so just print the address.
      onStatus(`Open this address in a browser to sign in with ${start.label}:\n${start.url}`);
      if (acceptPaste) onStatus(PASTE_CALLBACK_HINT);
    } else {
      onStatus(`Opening ${start.label} login in your browser...`);
      onStatus(`If the browser does not open, visit this link ${start.linkNote}:\n${start.url}`);
      try {
        await openUrl(start.url);
      } catch (error) {
        onStatus(
          `Could not open the browser automatically (${(error as Error).message}). Open the URL above.`,
        );
        if (acceptPaste) onStatus(PASTE_CALLBACK_HINT);
      }
    }
    stopPaste = watchLoginInput(callback, onStatus, acceptPaste, hooks?.skipCommand);
    onStatus(`${start.waitingText} (up to ${describeWait(start.timeoutMs)})...`);

    const handedOff = pollHandOff(handOff.id, { ...hooks?.handOff, signal: stopPolling.signal })
      .then(codeFromHandOff)
      .catch((error: unknown) => {
        // Polling stops when the pasted address or a timeout settles the race.
        if (stopPolling.signal.aborted) return new Promise<never>(() => {});
        throw error;
      });
    const code = await Promise.race([callback.waitForCode(start.timeoutMs), handedOff]);
    return await exchangeCodeAndPersist(config, start.client, code);
  } finally {
    stopPolling.abort();
    stopPaste();
    callback.stop().catch(() => {});
  }
}

/** The code from a hand-off, or the provider's error as an exception. */
function codeFromHandOff(result: HandOffResult): string {
  if ("error" in result) throw new Error(`Sign-in was not completed: ${result.error}`);
  return result.code;
}

/**
 * Sign in via Supabase OAuth (PKCE). The browser lands on devintern.com,
 * which hands the code back to this process.
 *
 * @param config - Supabase auth configuration.
 * @param provider - OAuth provider (`github`, `google`, or `x`).
 * @returns Authenticated user after successful browser sign-in.
 * @throws When OAuth initiation fails, the callback times out, or code exchange fails.
 */
export async function loginWithOAuth(
  config: SupabaseAuthConfig,
  provider: OAuthProvider,
  hooks?: LoginHooks,
): Promise<AuthenticatedUser> {
  return loginInBrowser(
    config,
    async (redirectTo) => {
      const client = createSupabaseClient(config);
      const label = loginMethodLabel(provider);
      const { data, error } = await client.auth.signInWithOAuth({
        provider,
        options: { redirectTo },
      });
      if (error) throw new Error(`Could not start ${label} login: ${error.message}`);
      if (!data.url) throw new Error("Supabase did not return an OAuth URL.");
      return {
        url: data.url,
        client,
        label,
        linkName: "sign-in link",
        linkNote: SIGN_IN_LINK_NOTE,
        timeoutMs: AUTH_CALLBACK_TIMEOUT_MS,
        waitingText: "Waiting for authentication callback",
      };
    },
    hooks,
  );
}

/**
 * Sign in with an emailed link (PKCE). Opens the devintern.com email sign-in
 * page, which asks for the address behind a captcha and has the link sent;
 * opening the emailed link completes the sign-in through the hand-off.
 *
 * @param config - Supabase auth configuration.
 * @param email - Address to prefill on the page; the person can change it there.
 * @returns Authenticated user after the emailed link is opened.
 * @throws When the callback times out or the code exchange fails.
 */
export async function loginWithEmail(
  config: SupabaseAuthConfig,
  email?: string,
  hooks?: LoginHooks,
): Promise<AuthenticatedUser> {
  return loginInBrowser(
    config,
    async (redirectTo) => {
      const link = createEmailSignInLink(redirectTo, email);
      const items = new Map([[PENDING_VERIFIER_KEY, JSON.stringify(link.codeVerifier)]]);
      return {
        url: link.url,
        client: createPkceClientWithStorage(config, items),
        label: "email",
        linkName: "email sign-in page",
        linkNote: EMAIL_LINK_NOTE,
        timeoutMs: EMAIL_AUTH_CALLBACK_TIMEOUT_MS,
        waitingText: "Enter your email on that page, then open the link we send",
      };
    },
    hooks,
  );
}

/**
 * Sign in using the resolved CLI login method (OAuth or email).
 *
 * @param config - Supabase auth configuration.
 * @param resolved - Login method and optional email from argv or prompts.
 * @returns Authenticated user after sign-in completes.
 * @throws When the chosen login flow fails.
 */
export async function login(
  config: SupabaseAuthConfig,
  resolved: ResolvedLogin,
  hooks?: LoginHooks,
): Promise<AuthenticatedUser> {
  if (resolved.method === "email") {
    return loginWithEmail(config, resolved.email, hooks);
  }
  return loginWithOAuth(config, resolved.method, hooks);
}

/** Supabase storage key for the two-step sign-in client (its verifier is `<key>-code-verifier`). */
const PENDING_STORAGE_KEY = "devintern-cli-auth";
const PENDING_VERIFIER_KEY = `${PENDING_STORAGE_KEY}-code-verifier`;

/**
 * Supabase client whose auth storage is a plain map, so the PKCE code
 * verifier can be saved after starting a sign-in and restored to finish it in
 * another process. Nothing else is persisted.
 */
function createPkceClientWithStorage(config: SupabaseAuthConfig, items: Map<string, string>) {
  return createClient(config.url, config.publishableKey, {
    auth: {
      flowType: "pkce",
      autoRefreshToken: false,
      // Custom storage applies only with persistSession; it is in memory.
      persistSession: true,
      storageKey: PENDING_STORAGE_KEY,
      storage: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => {
          items.set(key, value);
        },
        removeItem: (key: string) => {
          items.delete(key);
        },
      },
      detectSessionInUrl: false,
    },
  });
}

/** A sign-in started with {@link startPendingLogin}. */
export interface StartedPendingLogin {
  method: ResolvedLogin["method"];
  /** Set for email sign-in when an address was given: filled in on the page. */
  email?: string;
  /** Address to open in a browser (for email, the page that sends the link). */
  url: string;
  /** Address the browser lands on after sign-in. */
  redirectTo: string;
  /** When the pending sign-in stops being accepted (ISO 8601). */
  expiresAt: string;
  /**
   * True when an unexpired sign-in for the same method was already waiting
   * and is returned again (same address, same expiry) instead of replacing it.
   */
  reused?: boolean;
}

/**
 * A pending sign-in is shown again only while at least this much of it is
 * left, so the person still has time to finish it.
 */
export const PENDING_LOGIN_REUSE_MIN_REMAINING_MS = 5 * 60_000;

/** Options for {@link startPendingLogin} and {@link completePendingLogin}. */
export interface PendingLoginOptions {
  /** Current time in ms (tests). */
  now?: () => number;
  /** Command shown in errors to start a sign-in again. */
  startCommand?: string;
  /** Command shown to wait for the sign-in again (default `devintern login --complete`). */
  completeCommand?: string;
  /** Start a new sign-in even when one for the same method is still waiting. */
  fresh?: boolean;
  /**
   * How long {@link completePendingLogin} without an address waits for the
   * browser (default {@link PENDING_LOGIN_WAIT_MS}, never past the expiry).
   */
  waitMs?: number;
  /** Hand-off endpoints and polling (tests). */
  handOff?: HandOffOverrides;
}

/**
 * How long `--complete` without an address waits for the browser before it
 * gives up; running it again keeps waiting until the sign-in expires.
 */
export const PENDING_LOGIN_WAIT_MS = 10 * 60_000;

/**
 * The waiting sign-in to show again for this request, or `null`: same method
 * and address, handed off through devintern.com, with enough time left.
 * Never throws.
 */
async function reusablePendingLogin(
  config: SupabaseAuthConfig,
  resolved: ResolvedLogin,
  callbackUrl: string | undefined,
  now: number,
): Promise<StartedPendingLogin | null> {
  let pending: PendingLogin;
  try {
    pending = await readPendingLogin(pendingLoginPath(config), "", now);
  } catch {
    return null;
  }
  if (pending.method !== resolved.method) return null;
  // A sign-in an older CLI started redirects to 127.0.0.1; start a new one.
  if (!handOffIdFrom(pending.redirectTo, callbackUrl)) return null;
  const email = resolved.method === "email" ? resolved.email?.trim() : undefined;
  if ((pending.email ?? undefined) !== email) return null;
  if (!pending.url) return null;
  if (Date.parse(pending.expiresAt) - now < PENDING_LOGIN_REUSE_MIN_REMAINING_MS) return null;
  return {
    method: pending.method,
    ...(pending.email ? { email: pending.email } : {}),
    url: pending.url,
    redirectTo: pending.redirectTo,
    expiresAt: pending.expiresAt,
    reused: true,
  };
}

/** Sign-in address and PKCE verifier for a new pending sign-in. */
async function beginPendingSignIn(
  config: SupabaseAuthConfig,
  resolved: ResolvedLogin,
  redirectTo: string,
): Promise<{ url: string; codeVerifier: string }> {
  if (resolved.method === "email") {
    return createEmailSignInLink(redirectTo, resolved.email?.trim() || undefined);
  }
  const items = new Map<string, string>();
  const client = createPkceClientWithStorage(config, items);
  const { data, error } = await client.auth.signInWithOAuth({
    provider: resolved.method,
    options: { redirectTo, skipBrowserRedirect: true },
  });
  if (error) {
    throw new Error(`Could not start ${loginMethodLabel(resolved.method)} login: ${error.message}`);
  }
  if (!data.url) throw new Error("Supabase did not return an OAuth URL.");
  // Supabase stores JSON-encoded values; keep the plain verifier on disk.
  const stored = items.get(PENDING_VERIFIER_KEY);
  const codeVerifier = stored ? (JSON.parse(stored) as unknown) : undefined;
  if (typeof codeVerifier !== "string" || !codeVerifier) {
    throw new Error("Supabase did not create a PKCE code verifier.");
  }
  return { url: data.url, codeVerifier };
}

/**
 * Start a sign-in without waiting for it: build the sign-in address (for
 * email, the devintern.com page that sends the link), save the PKCE verifier
 * to an owner-only pending file next to the session file, and return. The
 * browser lands on devintern.com, and {@link completePendingLogin} collects
 * the code from there (or takes the address the browser landed on).
 *
 * Starting again while an unexpired sign-in for the same method is waiting
 * returns that one (`reused: true`) instead of invalidating the address
 * already shown, unless `options.fresh` is set.
 *
 * @param config - Supabase auth configuration.
 * @param resolved - Login method (for email, an optional address to fill in).
 * @param options - Clock and test overrides.
 * @returns The address to open and the expiry.
 * @throws When Supabase rejects the OAuth request.
 */
export async function startPendingLogin(
  config: SupabaseAuthConfig,
  resolved: ResolvedLogin,
  options: PendingLoginOptions = {},
): Promise<StartedPendingLogin> {
  if (!options.fresh) {
    const reused = await reusablePendingLogin(
      config,
      resolved,
      options.handOff?.callbackUrl,
      options.now?.() ?? Date.now(),
    );
    if (reused) return reused;
  }
  const { redirectTo } = createHandOff(options.handOff?.callbackUrl);
  const email = resolved.method === "email" ? resolved.email?.trim() || undefined : undefined;
  const { url, codeVerifier } = await beginPendingSignIn(config, resolved, redirectTo);
  const now = options.now?.() ?? Date.now();
  const expiresAt = new Date(now + PENDING_LOGIN_TTL_MS).toISOString();
  await writePendingLogin(pendingLoginPath(config), {
    version: 1,
    method: resolved.method,
    ...(email ? { email } : {}),
    redirectTo,
    url,
    codeVerifier,
    createdAt: new Date(now).toISOString(),
    expiresAt,
  });
  return { method: resolved.method, ...(email ? { email } : {}), url, redirectTo, expiresAt };
}

/**
 * Wait for the browser to finish a pending sign-in, collecting the code from
 * devintern.com.
 *
 * @throws {PendingLoginError} `bad-address` for a sign-in an older CLI started
 *   (it needs the pasted address), `not-finished` when the wait ends first.
 */
async function waitForPendingHandOff(
  pending: PendingLogin,
  options: PendingLoginOptions,
  now: number,
): Promise<HandOffResult> {
  const id = handOffIdFrom(pending.redirectTo, options.handOff?.callbackUrl);
  if (!id) {
    throw new PendingLoginError(
      "bad-address",
      "This sign-in ends on a 127.0.0.1 page. Pass the full address the browser landed on " +
        "(it contains `code=`).",
    );
  }
  const left = Date.parse(pending.expiresAt) - now;
  const waitMs = Math.max(0, Math.min(options.waitMs ?? PENDING_LOGIN_WAIT_MS, left));
  try {
    return await pollHandOff(id, { ...options.handOff, signal: AbortSignal.timeout(waitMs) });
  } catch {
    const again = options.completeCommand ?? "devintern login --complete";
    throw new PendingLoginError(
      "not-finished",
      `Nobody has finished signing in yet. Open ${pending.url ?? "the sign-in address"} in a ` +
        `browser and sign in, then run \`${again}\` again. ` +
        `The sign-in stays valid until ${pending.expiresAt}.`,
    );
  }
}

/** The code from a pasted address, checked against the pending sign-in. */
async function codeFromPastedAddress(
  address: string,
  pending: PendingLogin,
): Promise<HandOffResult> {
  const parsed = parsePastedCallback(address);
  if (!parsed) {
    throw new PendingLoginError(
      "bad-address",
      "That is not a sign-in address. Pass the full address the browser landed on " +
        "(it contains `code=`), or run `--complete` without one to wait for the browser.",
    );
  }
  if ("code" in parsed) {
    const mismatch = pastedAddressMismatch(address, pending);
    if (mismatch) throw new PendingLoginError("mismatch", mismatch);
  }
  return parsed;
}

/**
 * Finish a sign-in started with {@link startPendingLogin}: take the code from
 * the pasted address, or (without one) wait for the browser and collect it
 * from devintern.com; exchange it with the saved verifier, save the session
 * exactly as an interactive login does, and delete the pending file.
 *
 * @param config - Supabase auth configuration.
 * @param address - The address the browser landed on (or its `code=...`
 *   query); omit it to wait for the browser instead.
 * @param options - Clock, wait, and command overrides.
 * @returns The signed-in user.
 * @throws {PendingLoginError} When nothing is pending, it expired, the address
 *   is not a sign-in address or belongs to another sign-in, nobody finished
 *   signing in before the wait ended, or the exchange fails.
 */
export async function completePendingLogin(
  config: SupabaseAuthConfig,
  address: string | undefined,
  options: PendingLoginOptions = {},
): Promise<AuthenticatedUser> {
  const startCommand = options.startCommand ?? "devintern login github --no-wait";
  const path = pendingLoginPath(config);
  const now = options.now?.() ?? Date.now();
  const pending = await readPendingLogin(path, startCommand, now);
  const result = address?.trim()
    ? await codeFromPastedAddress(address, pending)
    : await waitForPendingHandOff(pending, options, now);
  if ("error" in result) {
    await removePendingLogin(path);
    throw new PendingLoginError(
      "oauth-error",
      `Sign-in was not completed: ${result.error}. Start again with \`${startCommand}\`.`,
    );
  }

  const items = new Map([[PENDING_VERIFIER_KEY, JSON.stringify(pending.codeVerifier)]]);
  const client = createPkceClientWithStorage(config, items);
  const { data, error } = await client.auth.exchangeCodeForSession(result.code);
  if (error || !data.session || !data.user) {
    // Keep the pending file: a mistyped code can be retried until it expires.
    throw new PendingLoginError(
      "exchange-failed",
      `Sign-in failed: ${error?.message || "no session was returned"}. The address works once, ` +
        "only on the host that started the sign-in, and only for a few minutes. " +
        `If it keeps failing, start again with \`${startCommand}\`.`,
    );
  }
  const user = await persistAuthenticatedSession(config, data.session, data.user);
  await removePendingLogin(path);
  return user;
}

/**
 * Sign in with GitHub OAuth.
 *
 * @param config - Supabase auth configuration.
 * @returns Authenticated user after GitHub sign-in.
 * @deprecated Use {@link loginWithOAuth} with `provider: "github"`.
 */
export async function loginWithGitHub(config: SupabaseAuthConfig): Promise<AuthenticatedUser> {
  return loginWithOAuth(config, "github");
}

/**
 * Sign out the current user and remove the local session file.
 *
 * No-op when no session file exists.
 *
 * @param config - Supabase auth configuration.
 */
export async function logout(config: SupabaseAuthConfig): Promise<void> {
  const stored = await readStoredSession(config);
  if (!stored) {
    return;
  }

  const client = createSupabaseClient(config);
  await client.auth.setSession({
    access_token: stored.accessToken,
    refresh_token: stored.refreshToken,
  });
  await client.auth.signOut();
  await removeFileIfExists(config.sessionFilePath);
}

/**
 * Load the stored session, refresh it with Supabase, and return the current user.
 *
 * @param config - Supabase auth configuration.
 * @returns Authenticated user, or `null` when no valid session is on disk.
 */
export async function getAuthenticatedUser(
  config: SupabaseAuthConfig,
): Promise<AuthenticatedUser | null> {
  const stored = await readStoredSession(config);
  if (!stored) {
    return null;
  }

  const client = createSupabaseClient(config);
  const { data: sessionData, error: sessionError } = await client.auth.setSession({
    access_token: stored.accessToken,
    refresh_token: stored.refreshToken,
  });

  if (sessionError || !sessionData.session) {
    return null;
  }

  const currentSession = sessionData.session;
  const { data: userData, error: userError } = await client.auth.getUser();
  if (userError || !userData.user) {
    return null;
  }

  await writeStoredSession(config, {
    accessToken: currentSession.access_token,
    refreshToken: currentSession.refresh_token,
    expiresAt: currentSession.expires_at ?? null,
    user: {
      id: userData.user.id,
      email: userData.user.email ?? null,
      createdAt: userData.user.created_at ?? null,
    },
  });

  return {
    id: userData.user.id,
    email: userData.user.email ?? null,
    createdAt: userData.user.created_at ?? null,
    accessToken: currentSession.access_token,
  };
}

/**
 * Return the authenticated user or fail with a login hint.
 *
 * @param config - Supabase auth configuration.
 * @param loginCommand - CLI command shown in the error when not signed in.
 * @returns Authenticated user.
 * @throws When no valid session exists.
 */
export async function requireAuthenticatedUser(
  config: SupabaseAuthConfig,
  loginCommand: string,
): Promise<AuthenticatedUser> {
  const user = await getAuthenticatedUser(config);
  if (!user) {
    throw new Error(`Not authenticated. Run \`${loginCommand}\` first.`);
  }
  return user;
}
