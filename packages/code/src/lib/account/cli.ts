import { readFileSync } from "fs";

import {
  completePendingLogin,
  getAuthenticatedUser,
  login,
  logout,
  parsePendingLogin,
  PendingLoginError,
  pendingLoginPath,
  promptForLoginMethod,
  startPendingLogin,
} from "@devintern/auth";
import type {
  AuthenticatedUser,
  ResolvedLogin,
  StartedPendingLogin,
  SupabaseAuthConfig,
} from "@devintern/auth";
import { loadSupabaseConfig } from "../cli/bootstrap";
import { exitAfterFlush, writeStdout as writeTrackedStdout } from "../cli/stdio";
import { hasHelpArg } from "../cli/help";
import { flushAnalytics, trackLoginResult } from "../observability/analytics";
import { parseLoginArgs } from "./login-args";
import type { LoginArgs } from "./login-args";
import { WORKER_LOGIN_COMMAND, WORKER_PILOT_OFFER } from "./worker-pilot";

/** `schema` of the `login --json` document. */
export const LOGIN_JSON_SCHEMA = "devintern.login";
/** Current `login --json` document version. */
export const LOGIN_JSON_VERSION = 1;

/** Help text for `devintern login` or `devintern worker login`. */
function loginUsage(commandName: string): string {
  const worker = commandName.startsWith(WORKER_LOGIN_COMMAND);
  return [
    `Usage: ${commandName} [method] [options]${worker ? " [--workspace <path>]" : ""}`,
    `       ${commandName} <method> --no-wait [--json]`,
    `       ${commandName} --complete ['<address>'] [--json]`,
    "",
    worker
      ? `Sign in for the worker workspace (starts your ${WORKER_PILOT_OFFER}).`
      : "Sign in and persist the local auth session.",
    "",
    "Methods:",
    "  github | google | x     OAuth provider (browser sign-in)",
    "  email [address]         Email sign-in link (enter the address on devintern.com)",
    "",
    "Options:",
    "  --provider <method>     OAuth provider or 'email'",
    "  --email <address>       Email sign-in with this address filled in",
    "  --no-wait               Print the sign-in address and confirmation code and exit;",
    "                          finish with --complete",
    "  --complete [<address>]  Finish a --no-wait sign-in: waits until you sign in in",
    "                          the browser, or takes the address the browser landed on",
    "  --json                  Print one JSON document on stdout",
    ...(worker
      ? [
          "  --no-relay              Do not pair the DevIntern relay after signing in",
          "  --workspace <path>      Use this workspace.toml",
        ]
      : []),
    "  -h, --help              Display this help message",
    "",
    "When no method is given, an interactive prompt asks how to sign in.",
    "If the sign-in page asks for a code, enter the confirmation code printed here.",
    ...(worker
      ? [
          "Once signed in, the workspace is paired with the DevIntern relay for instant",
          "events (without waiting for the GitHub App approval), and a worker service that",
          "`worker init --non-interactive --start` deferred is installed and started.",
        ]
      : []),
    "If the browser runs on another machine (SSH, a container), paste the address",
    "it ends on into this terminal, or use --no-wait and --complete.",
  ].join("\n");
}

/** JSON summary of a started `--no-wait` sign-in (also embedded by `worker init`). */
export interface PendingSignIn {
  url: string;
  /** Code for the person to enter if the sign-in page asks for one. */
  confirmationCode: string;
  method: StartedPendingLogin["method"];
  expiresAt: string;
  /** Command that finishes the sign-in on this host. */
  complete: string;
  /** True when this is the sign-in already waiting (same address), not a new one. */
  reused?: boolean;
}

/**
 * Summarize a started sign-in with the command that finishes it.
 *
 * @param started - Result of `startPendingLogin`.
 * @param commandName - Login command (may include `--workspace <path>`).
 * @param options.noRelay - Carry `--no-relay` over to the `--complete` command,
 *   so finishing the sign-in skips relay pairing like the start did.
 * @returns The `{url, confirmationCode, method, expiresAt, complete}` summary.
 */
export function pendingSignInSummary(
  started: StartedPendingLogin,
  commandName: string,
  options: { noRelay?: boolean } = {},
): PendingSignIn {
  return {
    url: started.url,
    confirmationCode: started.confirmationCode,
    method: started.method,
    expiresAt: started.expiresAt,
    complete: `${commandName} --complete${options.noRelay ? " --no-relay" : ""}`,
    ...(started.reused ? { reused: true } : {}),
  };
}

/**
 * Text instructions for a started sign-in.
 *
 * @param signIn - Summary from {@link pendingSignInSummary}.
 * @returns Lines to print.
 */
export function renderPendingSignIn(signIn: PendingSignIn): string[] {
  const first =
    signIn.method === "email"
      ? [
          "Open this address in a browser on any machine, enter your email, and open the",
          "sign-in link we send:",
          `  ${signIn.url}`,
        ]
      : ["Open this address in a browser on any machine and sign in:", `  ${signIn.url}`];
  return [
    ...(signIn.reused
      ? ["A sign-in started earlier is still waiting; this is the same address, still valid.", ""]
      : []),
    ...first,
    "",
    "If the page asks for a code, enter this one (never give it to anyone else):",
    `  ${signIn.confirmationCode}`,
    "",
    "Then run this on this host. It waits until you have signed in:",
    `  ${signIn.complete}`,
    "",
    `The sign-in finishes only on this host and is valid until ${signIn.expiresAt}.`,
  ];
}

/** Injectable sign-in functions (tests). */
export interface LoginCommandDeps {
  login?: typeof login;
  startPendingLogin?: typeof startPendingLogin;
  completePendingLogin?: typeof completePendingLogin;
  promptForLoginMethod?: typeof promptForLoginMethod;
  /** stdout writer for the JSON document. */
  writeStdout?: (text: string) => void;
  /**
   * `worker login`: what follows a sign-in (relay pairing; with `signedIn`, a
   * service `worker init --start` deferred). Prints its own text; the fields
   * it returns are added to the JSON document. Never fails the sign-in.
   */
  afterSignIn?: (ctx: AfterSignInContext) => Promise<Record<string, unknown>>;
  /** `worker login --no-wait`: the user already signed in, whose session pairs the relay. */
  currentUser?: () => Promise<AuthenticatedUser | null>;
}

/** What {@link LoginCommandDeps.afterSignIn} is told about the login. */
export interface AfterSignInContext {
  json: boolean;
  /** `--no-relay`: skip relay pairing. */
  noRelay: boolean;
  /** True when this command completed a sign-in; false for an existing session (`--no-wait`). */
  signedIn: boolean;
  /**
   * When the pending sign-in this `--complete` finished began (ISO 8601), if
   * it could be read. A follow-up uses it to tell this sign-in's deferred
   * choices apart from an earlier setup's.
   */
  pendingSignInStartedAt?: string;
}

/** Sign-in method from the parsed arguments, prompting when one is missing. */
async function resolveMethod(args: LoginArgs, deps: LoginCommandDeps): Promise<ResolvedLogin> {
  if (!args.method) return (deps.promptForLoginMethod ?? promptForLoginMethod)();
  if (args.method === "email") {
    return { method: "email", ...(args.email ? { email: args.email } : {}) };
  }
  return { method: args.method };
}

function signedInDoc(user: AuthenticatedUser) {
  return {
    schema: LOGIN_JSON_SCHEMA,
    version: LOGIN_JSON_VERSION,
    result: "signed_in" as const,
    user: { id: user.id, email: user.email },
  };
}

/**
 * Finish a `--no-wait` sign-in: from the pasted address, or by waiting for
 * the browser when `--complete` has none.
 *
 * @returns The signed-in user, and when the pending sign-in began if known.
 */
async function completeSignIn(
  args: LoginArgs,
  config: SupabaseAuthConfig,
  commandName: string,
  deps: LoginCommandDeps,
): Promise<{ user: AuthenticatedUser; startedAt?: string }> {
  // Read-only: `completePendingLogin` owns rejecting or deleting the file.
  const startedAt = pendingSignInStartedAt(config);
  const completeCommand = `${commandName} --complete${args.noRelay ? " --no-relay" : ""}`;
  if (!args.complete && !args.json) {
    console.log("Waiting for you to finish signing in in the browser...");
  }
  const user = await (deps.completePendingLogin ?? completePendingLogin)(
    config,
    args.complete || undefined,
    { startCommand: `${commandName} github --no-wait`, completeCommand },
  );
  return { user, ...(startedAt !== undefined ? { startedAt } : {}) };
}

/**
 * Run a parsed `login` command and report the result.
 *
 * @param args - Parsed arguments.
 * @param config - Supabase auth configuration for the session file.
 * @param commandName - Command shown in messages (may include `--workspace <path>`).
 * @param deps - Injectable sign-in functions.
 * @returns Process exit code.
 */
export async function executeLogin(
  args: LoginArgs,
  config: SupabaseAuthConfig,
  commandName: string,
  deps: LoginCommandDeps = {},
): Promise<number> {
  const writeStdout = deps.writeStdout ?? writeTrackedStdout;
  const worker = commandName.startsWith(WORKER_LOGIN_COMMAND);
  let method: string | undefined = args.method;
  try {
    if (args.complete !== undefined) {
      const { user, startedAt } = await completeSignIn(args, config, commandName, deps);
      await reportSignedIn(user, args, worker, writeStdout, deps.afterSignIn, startedAt);
      await trackLoginResult({ outcome: "succeeded" });
      return 0;
    }
    const resolved = await resolveMethod(args, deps);
    method = resolved.method;
    if (args.noWait) {
      const started = await (deps.startPendingLogin ?? startPendingLogin)(config, resolved);
      const summary = pendingSignInSummary(started, commandName, {
        noRelay: args.noRelay === true,
      });
      if (!args.json) {
        console.log(renderPendingSignIn(summary).join("\n"));
      }
      // Already signed in: that session pairs the relay now.
      const existing = deps.afterSignIn ? await currentUserOrNull(deps) : null;
      const extra =
        existing && deps.afterSignIn
          ? await safeAfterSignIn(deps.afterSignIn, { ...contextFor(args), signedIn: false })
          : {};
      if (args.json) {
        writeStdout(
          `${JSON.stringify(
            {
              schema: LOGIN_JSON_SCHEMA,
              version: LOGIN_JSON_VERSION,
              result: "pending",
              ...summary,
              ...(existing ? { signedInAs: { id: existing.id, email: existing.email } } : {}),
              ...extra,
            },
            null,
            2,
          )}\n`,
        );
      }
      return 0;
    }
    const user = await (deps.login ?? login)(config, resolved);
    await reportSignedIn(user, args, worker, writeStdout, deps.afterSignIn);
    await trackLoginResult({ outcome: "succeeded", method: resolved.method });
    return 0;
  } catch (error) {
    const message = (error as Error).message;
    const noTerminal = (error as Error).name === "AbortError";
    const hint = noTerminal
      ? `No terminal to answer the prompt. Pass it as arguments: \`${commandName} github\` ` +
        `(or google, x) or \`${commandName} email\`.`
      : undefined;
    if (args.json) {
      writeStdout(
        `${JSON.stringify(
          {
            schema: LOGIN_JSON_SCHEMA,
            version: LOGIN_JSON_VERSION,
            result: "failure",
            error: hint ? `${message} ${hint}` : message,
            ...(error instanceof PendingLoginError ? { code: error.code } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      console.error(`❌ ${message}`);
      if (hint) console.error(`   ${hint}`);
    }
    await trackLoginResult({ outcome: "failed", method });
    return 1;
  }
}

function contextFor(args: LoginArgs): Omit<AfterSignInContext, "signedIn"> {
  return { json: args.json, noRelay: args.noRelay === true };
}

/** When the pending sign-in at `config` began, or undefined when it cannot be read. */
function pendingSignInStartedAt(config: SupabaseAuthConfig): string | undefined {
  try {
    return parsePendingLogin(readFileSync(pendingLoginPath(config), "utf8"))?.createdAt;
  } catch {
    return undefined;
  }
}

async function currentUserOrNull(deps: LoginCommandDeps): Promise<AuthenticatedUser | null> {
  try {
    return (await deps.currentUser?.()) ?? null;
  } catch {
    return null;
  }
}

/** Run the follow-up; a failure there is reported, never a failed sign-in. */
async function safeAfterSignIn(
  afterSignIn: NonNullable<LoginCommandDeps["afterSignIn"]>,
  ctx: AfterSignInContext,
): Promise<Record<string, unknown>> {
  try {
    return await afterSignIn(ctx);
  } catch (error) {
    const message = (error as Error).message;
    console.error(`⚠️  Signed in, but the follow-up setup failed: ${message}`);
    return { followUpError: message };
  }
}

async function reportSignedIn(
  user: AuthenticatedUser,
  args: LoginArgs,
  worker: boolean,
  writeStdout: (text: string) => void,
  afterSignIn: LoginCommandDeps["afterSignIn"],
  pendingSignInStartedAt?: string,
): Promise<void> {
  if (!args.json) {
    console.log(`✅ Signed in as ${user.email || user.id}`);
    if (worker) {
      console.log(
        `   Your ${WORKER_PILOT_OFFER} starts when the worker first starts. Check with \`devintern worker doctor\`.`,
      );
    }
  }
  const extra = afterSignIn
    ? await safeAfterSignIn(afterSignIn, {
        ...contextFor(args),
        signedIn: true,
        ...(pendingSignInStartedAt ? { pendingSignInStartedAt } : {}),
      })
    : {};
  if (args.json) writeStdout(`${JSON.stringify({ ...signedInDoc(user), ...extra }, null, 2)}\n`);
}

const LOGOUT_USAGE = [
  "Usage: devintern logout",
  "",
  "Clear the local auth session.",
  "",
  "Options:",
  "  -h, --help  Display this help message",
].join("\n");

const WHOAMI_USAGE = [
  "Usage: devintern whoami",
  "",
  "Show the currently authenticated user, if any.",
  "",
  "Options:",
  "  -h, --help  Display this help message",
].join("\n");

/**
 * `devintern login` — sign in and persist the local auth session.
 *
 * @param argv - Process-style argv (`["devintern", "login", ...]`).
 * @param configDir - State directory that receives the session file.
 * @param commandName - Command shown in hints (`devintern worker login` for workers).
 * @param followUp - `worker login`: relay pairing and a deferred service start after signing in.
 */
export async function runLoginCommand(
  argv: string[],
  configDir?: string,
  commandName = "devintern login",
  followUp: Pick<LoginCommandDeps, "afterSignIn" | "currentUser"> = {},
): Promise<never> {
  const loginIndex = argv.indexOf("login");
  const rest = loginIndex >= 0 ? argv.slice(loginIndex + 1) : [];
  const parsed = parseLoginArgs(rest, commandName);
  if (!parsed.ok) {
    if (rest.includes("--json")) {
      writeTrackedStdout(
        `${JSON.stringify(
          {
            schema: LOGIN_JSON_SCHEMA,
            version: LOGIN_JSON_VERSION,
            result: "failure",
            error: parsed.error,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      console.error(`❌ ${parsed.error}`);
    }
    return exitAfterFlush(1);
  }
  if (parsed.args.help) {
    console.log(loginUsage(commandName));
    process.exit(0);
  }
  if (parsed.args.json) {
    // stdout carries only the JSON document; progress messages go to stderr.
    const toStderr = (...parts: unknown[]) => console.error(...parts);
    console.log = toStderr;
    console.info = toStderr;
    console.warn = toStderr;
  }
  const code = await executeLogin(parsed.args, loadSupabaseConfig(configDir), commandName, {
    ...followUp,
    writeStdout: writeTrackedStdout,
  });
  await flushAnalytics();
  return exitAfterFlush(code);
}

/** `devintern logout` — clear the local auth session. */
export async function runLogoutCommand(): Promise<never> {
  if (hasHelpArg(process.argv.slice(2))) {
    console.log(LOGOUT_USAGE);
    process.exit(0);
  }
  const supabaseConfig = loadSupabaseConfig();
  await logout(supabaseConfig);
  console.log("✅ Signed out");
  process.exit(0);
}

/** `devintern whoami` — print the currently authenticated user, if any. */
export async function runWhoamiCommand(): Promise<never> {
  if (hasHelpArg(process.argv.slice(2))) {
    console.log(WHOAMI_USAGE);
    process.exit(0);
  }
  const supabaseConfig = loadSupabaseConfig();
  const user = await getAuthenticatedUser(supabaseConfig);
  if (!user) {
    console.log("Not signed in. Run `devintern login`.");
    process.exit(0);
  }
  console.log(`Signed in as ${user.email || user.id}`);
  process.exit(0);
}
