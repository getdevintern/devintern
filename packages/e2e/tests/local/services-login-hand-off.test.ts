/**
 * `devintern login github --no-wait` and `--complete` through the
 * devintern.com hand-off, fully offline: the test plays the browser. It reads
 * the hand-off id from the printed address and arms `FakeCliAuth` with the
 * code, which the built CLI collects and exchanges against `FakeSupabaseAuth`.
 *
 * The session and the pending sign-in live in `<workspace>/state/code/`.
 */
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { cliPath } from "../../helpers/fixture-workspace";
import { command } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { newSession, storeSession } from "../../helpers/signed-in-worker";
import type { Session } from "../../helpers/signed-in-worker";
import { redactSecrets, releaseAll } from "../../helpers/tracker-forge-pr";
import { FakeCliAuth } from "../../providers/fake-cli-auth";
import { FakeSupabaseAuth } from "../../providers/fake-supabase-auth";

const cliTest = test.skipIf(!existsSync(cliPath));

const PRELOADS = ["supabase-redirect-preload.cjs", "license-api-redirect-preload.cjs"]
  .map((name) => `--preload ${resolve(import.meta.dir, "../../helpers", name)}`)
  .join(" ");
const CALLBACK_URL = "https://devintern.com/auth/cli-callback";
const START_AGAIN = "`devintern login github --no-wait`";
const SIGNED_IN = "Signed in as e2e@example.invalid";
const SIGNED_OUT = "Not signed in. Run `devintern login`.";

/** The `devintern.login` document, as far as these tests read it. */
interface LoginDocument {
  result: string;
  url: string;
  confirmationCode: string;
  expiresAt: string;
  error: string;
}

interface StartedSignIn {
  document: LoginDocument;
  /** Hand-off id and confirmation hash from the redirect in the address. */
  id: string;
  confirm: string;
  /** S256 PKCE challenge from the address. */
  challenge: string;
}

interface LoginFixture {
  site: FakeCliAuth;
  auth: FakeSupabaseAuth;
  /** The session the fake issues for {@link code}. */
  session: Session;
  /** The auth code the browser brings back. */
  code: string;
  sessionPath: string;
  pendingPath: string;
  /** Run the CLI; its output and the files on disk must hold no secret. */
  run(args: string[]): Promise<CommandResult>;
  /** `login github --no-wait --json`, with the code exchange armed for it. */
  start(): Promise<StartedSignIn>;
}

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("base64url");

async function withLogin(body: (fixture: LoginFixture) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-login-"));
  const secrets: string[] = [];
  let proxy: RecordingProxy | undefined;
  let site: FakeCliAuth | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    site = new FakeCliAuth();
    const session = newSession(secrets);
    auth = new FakeSupabaseAuth(session.accessToken);
    const code = crypto.randomUUID();
    secrets.push(code);

    // Browser launchers that only leave a mark. With a display set, the CLI
    // would start one if it tried to, so an absent mark proves it did not.
    const binDir = join(root, "bin");
    const browserMark = join(root, "browser-opened");
    mkdirSync(binDir);
    for (const launcher of ["xdg-open", "open"]) {
      writeFileSync(join(binDir, launcher), `#!/bin/sh\n: > '${browserMark}'\n`, { mode: 0o755 });
    }
    const base = isolatedEnvironment(root);
    const env: Record<string, string> = {
      ...base,
      ...proxyEnvironment(proxy.url),
      PATH: [binDir, base.PATH].join(delimiter),
      DISPLAY: ":e2e",
      E2E_SUPABASE_URL: auth.url,
      E2E_DEVINTERN_URL: site.url,
      BUN_OPTIONS: PRELOADS,
    };
    const workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, "workspace.toml"), '[defaults]\ntracker = "markdown"\n');
    const stateDir = join(workspaceDir, "state", "code");
    const sessionPath = join(stateDir, ".auth-session.json");
    const pendingPath = join(stateDir, ".auth-pending.json");

    const expectNoLeak = (result: CommandResult): void => {
      const leaks = (text: string) =>
        secrets.some(
          (secret) => text.includes(secret) || text.includes(encodeURIComponent(secret)),
        );
      const files = readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => path !== sessionPath && path !== pendingPath);
      // Booleans and paths only, so a failure cannot print a secret.
      expect([result.stdout, result.stderr].map(leaks)).toEqual([false, false]);
      expect(files.filter((path) => leaks(readFileSync(path, "latin1")))).toEqual([]);
      if (existsSync(pendingPath)) {
        // The pending file owns the verifier, and nothing the browser returned.
        const pending = readFileSync(pendingPath, "utf8");
        expect(
          [code, session.accessToken, session.refreshToken].some((s) => pending.includes(s)),
        ).toBe(false);
      }
    };
    const run = async (args: string[]): Promise<CommandResult> => {
      const result = await command([process.execPath, cliPath, ...args], root, env, 30_000);
      expectNoLeak(result);
      return result;
    };
    const start = async (): Promise<StartedSignIn> => {
      const started = await run(["login", "github", "--no-wait", "--json"]);
      expect(started.exitCode, started.stderr).toBe(0);
      // JSON.parse rejects anything on stdout besides the one document.
      const document = JSON.parse(started.stdout) as LoginDocument;
      const { codeVerifier } = JSON.parse(readFileSync(pendingPath, "utf8")) as {
        codeVerifier: string;
      };
      expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
      secrets.push(codeVerifier);
      // The verifier is only known now: check the start's own output again.
      expectNoLeak(started);
      const url = new URL(document.url);
      const redirect = new URL(url.searchParams.get("redirect_to") ?? "");
      expect(redirect.origin + redirect.pathname).toBe(CALLBACK_URL);
      const challenge = url.searchParams.get("code_challenge") ?? "";
      auth!.allowCodeExchange(code, { challenge, refreshToken: session.refreshToken });
      return {
        document,
        id: redirect.searchParams.get("id") ?? "",
        confirm: redirect.searchParams.get("confirm") ?? "",
        challenge,
      };
    };

    await body({ site, auth, session, code, sessionPath, pendingPath, run, start });
    expect(existsSync(browserMark)).toBe(false);
    expect(proxy.requests()).toEqual([]);
    expect(site.outcomes).not.toContain("rejected");
    expect(auth.requests.filter((request) => !request.authorized)).toEqual([]);
  } catch (error) {
    if (error instanceof Error) error.message = redactSecrets(error.message, secrets);
    failure = error;
  }
  failure = await releaseAll(
    [
      ["pickup endpoint", () => site?.stop()],
      ["fake Supabase auth", () => auth?.stop()],
      ["recording proxy", async () => await proxy?.close()],
      ["fixture root", () => rmSync(root, { recursive: true, force: true })],
    ],
    failure,
    secrets,
  );
  if (failure) throw failure;
}

cliTest(
  "login --no-wait, then --complete, signs in through the hand-off until logout",
  () =>
    withLogin(async (fixture) => {
      const { site, auth, session, code, sessionPath, pendingPath, run, start } = fixture;
      const startedAt = Date.now();
      const { document, id, confirm, challenge } = await start();
      expect(document).toMatchObject({
        schema: "devintern.login",
        version: 1,
        result: "pending",
        method: "github",
        complete: "devintern login --complete",
      });
      expect(Date.parse(document.expiresAt)).toBeGreaterThan(startedAt);
      const url = new URL(document.url);
      expect(url.pathname).toBe("/auth/v1/authorize");
      expect(url.searchParams.get("provider")).toBe("github");
      expect(url.searchParams.get("code_challenge_method")?.toLowerCase()).toBe("s256");
      expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // The site compares this hash with the code the person types.
      const typed = document.confirmationCode.replace("-", "");
      expect(confirm).toBe(sha256(`devintern-cli-confirm:v1:${id}:${typed}`));
      expect(mode(pendingPath)).toBe("600");
      expect(existsSync(sessionPath)).toBe(false);
      // Starting contacts nobody.
      expect(auth.requests).toEqual([]);
      expect(site.outcomes).toEqual([]);

      site.arm(id, { status: "complete", code });
      const completed = await run(["login", "--complete", "--json"]);
      expect(completed.exitCode, completed.stdout + completed.stderr).toBe(0);
      expect(JSON.parse(completed.stdout)).toEqual({
        schema: "devintern.login",
        version: 1,
        result: "signed_in",
        user: { id: "00000000-0000-4000-8000-0000000000e2", email: "e2e@example.invalid" },
      });
      expect(site.outcomes).toEqual(["pending", "complete"]);
      // One exchange, accepted only with the verifier behind the challenge.
      expect(auth.requests).toEqual([{ method: "POST", path: "/auth/v1/token", authorized: true }]);
      expect(existsSync(pendingPath)).toBe(false);
      expect(mode(sessionPath)).toBe("600");
      const saved = JSON.parse(readFileSync(sessionPath, "utf8")) as Session;
      expect(saved.accessToken === session.accessToken).toBe(true);
      expect(saved.refreshToken === session.refreshToken).toBe(true);

      const whoami = await run(["whoami"]);
      expect(whoami.exitCode, whoami.stderr).toBe(0);
      expect(whoami.stdout.trim()).toBe(SIGNED_IN);

      const logout = await run(["logout"]);
      expect(logout.exitCode, logout.stderr).toBe(0);
      expect(logout.stdout.trim()).toBe("✅ Signed out");
      expect(existsSync(sessionPath)).toBe(false);
      expect(auth.requests.at(-1)?.path).toBe("/auth/v1/logout");

      const after = await run(["whoami"]);
      expect(after.exitCode, after.stderr).toBe(0);
      expect(after.stdout.trim()).toBe(SIGNED_OUT);
    }),
  90_000,
);

interface Refusal {
  /** Bring the sign-in into the refused state; returns the `--complete` address, if any. */
  arrange(fixture: LoginFixture): Promise<string | undefined>;
  code: string;
  /** Parts of the error: what happened, and the next step. */
  error: string[];
  /** Whether the pending sign-in can still be completed afterwards. */
  keepsPending: boolean;
  /** Answers the pickup endpoint gave. */
  pickups: string[];
}

const refusals: Array<[string, Refusal]> = [
  [
    "the site reports a provider error",
    {
      arrange: async ({ site, start }) => {
        site.arm((await start()).id, { status: "error", error: "E2E user denied access" });
        return undefined;
      },
      code: "oauth-error",
      error: [
        "Sign-in was not completed: E2E user denied access.",
        `Start again with ${START_AGAIN}.`,
      ],
      keepsPending: false,
      pickups: ["pending", "error"],
    },
  ],
  [
    "the pasted address belongs to another sign-in",
    {
      arrange: async ({ code, start }) => {
        await start();
        // A code that would work: only the id in the address is wrong.
        return `${CALLBACK_URL}?id=${sha256("another sign-in")}&code=${code}`;
      },
      code: "mismatch",
      error: [
        "is not from the sign-in waiting on this host",
        "Paste the address from the latest sign-in link.",
      ],
      keepsPending: true,
      pickups: [],
    },
  ],
  [
    "no sign-in is pending",
    {
      arrange: async () => undefined,
      code: "missing",
      error: [
        "No sign-in is waiting to be completed on this host.",
        `Start one with ${START_AGAIN}.`,
      ],
      keepsPending: false,
      pickups: [],
    },
  ],
  [
    "the pending file is readable by other users",
    {
      arrange: async ({ site, code, pendingPath, start }) => {
        site.arm((await start()).id, { status: "complete", code });
        chmodSync(pendingPath, 0o644);
        return undefined;
      },
      code: "unsafe",
      error: ["was readable by other users (mode 0644)", `Start again with ${START_AGAIN}.`],
      keepsPending: false,
      pickups: [],
    },
  ],
];

const refusalCases = refusals.flatMap(([label, refusal]) => [
  [label, "writes no session", refusal, false] as const,
  [label, "keeps the existing session", refusal, true] as const,
]);

cliTest.each(refusalCases)(
  "login --complete is refused when %s, and %s",
  (_label, _outcome, refusal, signedIn) =>
    withLogin(async (fixture) => {
      const { site, auth, session, sessionPath, pendingPath, run } = fixture;
      if (signedIn) storeSession(sessionPath, session);
      const sessionBefore = signedIn ? readFileSync(sessionPath, "utf8") : undefined;
      const address = await refusal.arrange(fixture);
      const pendingBefore = existsSync(pendingPath) ? readFileSync(pendingPath, "utf8") : undefined;

      const refused = await run(["login", "--complete", ...(address ? [address] : []), "--json"]);
      expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
      const document = JSON.parse(refused.stdout) as LoginDocument;
      expect(document).toMatchObject({
        schema: "devintern.login",
        version: 1,
        result: "failure",
        code: refusal.code,
      });
      for (const part of refusal.error) expect(document.error).toContain(part);
      expect(site.outcomes as string[]).toEqual(refusal.pickups);
      // Refused before the code exchange.
      expect(auth.requests).toEqual([]);
      // Compared as booleans so a failure cannot print a token or verifier.
      expect(existsSync(pendingPath)).toBe(refusal.keepsPending);
      if (refusal.keepsPending) {
        expect(readFileSync(pendingPath, "utf8") === pendingBefore).toBe(true);
      }
      expect(existsSync(sessionPath)).toBe(signedIn);
      if (signedIn) expect(readFileSync(sessionPath, "utf8") === sessionBefore).toBe(true);

      const whoami = await run(["whoami"]);
      expect(whoami.exitCode, whoami.stderr).toBe(0);
      expect(whoami.stdout.trim()).toBe(signedIn ? SIGNED_IN : SIGNED_OUT);
    }),
  90_000,
);
