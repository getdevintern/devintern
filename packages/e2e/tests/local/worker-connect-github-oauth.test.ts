/**
 * "Sign in with GitHub" end to end, fully offline: `devintern worker doctor`
 * asks for the sign-in, `devintern worker connect github` runs it headless
 * (`--no-wait --json`, then `--status --json`), and doctor reports the result.
 *
 * The workspace takes tasks from GitHub Issues while its repository is hosted
 * elsewhere, so there is no App pairing in front of the sign-in. `FakeRelay`
 * answers with the deployed relay's shapes: `github-oauth-start` returns only
 * `authorizeUrl` and an epoch-millisecond `expiresAt`, no `clientId`.
 */
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { FakeRelay } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { freePort } from "../../helpers/free-port";
import { command } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { stubHarness } from "../../helpers/sandbox";
import { storeSession } from "../../helpers/signed-in-worker";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";

const SUPABASE_PRELOAD = resolve(import.meta.dir, "../../helpers/supabase-redirect-preload.cjs");
const AUTHORIZE_URL = "https://github.com/login/oauth/authorize?client_id=Iv23.e2e";

interface NextStep {
  id: string;
  command: string;
  url?: string;
}

interface Document {
  result?: string;
  nextSteps?: NextStep[];
  checks?: Array<{ name?: string; id?: string; status: string; detail?: string }>;
  [key: string]: unknown;
}

const document = (result: CommandResult) => JSON.parse(result.stdout) as Document;

test.skipIf(!existsSync(cliPath))(
  "connect github --no-wait --json signs in through the relay, --status --json finishes, and doctor reports the login",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-github-oauth-"));
    const sessionToken = fakeAccessToken("e2e-user");
    const accessToken = `ghu_e2e${crypto.randomUUID().replace(/-/g, "")}`;
    const refreshToken = `ghr_e2e${crypto.randomUUID().replace(/-/g, "")}`;
    let poll = "pending";
    let relay: FakeRelay | undefined;
    let auth: FakeSupabaseAuth | undefined;
    let proxy: RecordingProxy | undefined;
    try {
      relay = new FakeRelay({
        token: `drt_e2e${crypto.randomUUID().replace(/-/g, "")}`,
        accessToken: sessionToken,
        capabilities: { githubUserTokens: true },
        connectActions: (action) => {
          switch (action) {
            case "github-oauth-start":
              return { body: { authorizeUrl: AUTHORIZE_URL, expiresAt: Date.now() + 600_000 } };
            case "github-oauth-poll":
              return { body: { status: poll } };
            case "github-oauth-token":
              return {
                body: {
                  accessToken,
                  expiresAt: Date.now() + 8 * 3_600_000,
                  refreshToken,
                  refreshTokenExpiresAt: Date.now() + 182 * 24 * 3_600_000,
                  login: "octocat",
                  userId: 583231,
                },
              };
            default:
              return undefined;
          }
        },
      });
      auth = new FakeSupabaseAuth(sessionToken);
      proxy = await startRecordingProxy();
      const env: Record<string, string> = {
        ...isolatedEnvironment(root),
        ...proxyEnvironment(proxy.url),
        WORKER_RELAY_URL: relay.url,
        E2E_SUPABASE_URL: auth.url,
        BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD}`,
        // Doctor asks the agent for its sign-in: never the contributor's own CLI.
        CLAUDE_CODE_CLI_PATH: stubHarness(root, "claude"),
        // Doctor probes the dashboard port: never the default one.
        DASHBOARD_PORT: String(await freePort()),
      };
      const workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(
        join(workspaceDir, "workspace.toml"),
        [
          "[defaults]",
          'tracker = "github"',
          'task_query = "is:open label:devintern"',
          "",
          "[[repos]]",
          'name = "app"',
          'remote = "git@bitbucket.org:acme/app.git"',
          "",
        ].join("\n"),
      );
      writeFileSync(join(workspaceDir, ".env"), "TASK_TRACKER=github\nGITHUB_REPO=acme/issues\n", {
        mode: 0o600,
      });
      storeSession(join(workspaceDir, "state", "code", ".auth-session.json"), {
        accessToken: sessionToken,
        refreshToken: "e2e-session-refresh",
      });
      const devintern = (args: string[]) =>
        command([process.execPath, cliPath, "worker", ...args], root, env);

      // 1. Doctor asks for the sign-in instead of a token.
      const before = await devintern(["doctor", "--json"]);
      expect(before.stdout).toContain("github_authorize");
      expect(before.stdout).toContain("devintern worker connect github --no-wait --json");

      // 2. Headless start: nothing is paired, a person has to approve.
      const started = await devintern(["connect", "github", "--no-wait", "--json"]);
      expect(started.exitCode, started.stderr).toBe(2);
      const startedDoc = document(started);
      expect(startedDoc).toMatchObject({
        schema: "devintern.worker-connect",
        target: "github",
        result: "action_required",
        authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
      });
      const [step] = startedDoc.nextSteps!;
      expect(step).toMatchObject({ id: "github_authorize", url: AUTHORIZE_URL });
      expect(step!.command).toStartWith("devintern worker connect github --status --json");
      const credentialPath = join(workspaceDir, "credentials", "github.json");
      expect(existsSync(credentialPath)).toBe(false);

      // 3. Not approved yet.
      const waiting = await devintern(["connect", "github", "--status", "--json"]);
      expect(waiting.exitCode, waiting.stderr).toBe(0);
      expect(document(waiting)).toMatchObject({ result: "pending" });
      expect(existsSync(credentialPath)).toBe(false);

      // 4. Approved: the same command exchanges and stores the tokens.
      poll = "authorized";
      const finished = await devintern(["connect", "github", "--status", "--json"]);
      expect(finished.exitCode, finished.stderr).toBe(0);
      expect(document(finished)).toMatchObject({
        target: "github",
        result: "connected",
        credential: { kind: "oauth" },
        login: "octocat",
      });
      expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(credentialPath, "utf8"))).toMatchObject({
        accessToken,
        refreshToken,
        clientId: "Iv23.e2e",
        login: "octocat",
      });
      expect(proxy.requests()).toEqual([]);

      // 5. Doctor names the credential. Its query dry run tries GitHub, which the proxy refuses.
      const after = await devintern(["doctor", "--json"]);
      expect(after.stdout).toContain("GitHub credential");
      expect(after.stdout).toContain("oauth, login octocat");
      expect(after.stdout).not.toContain("github_authorize");

      for (const result of [before, started, waiting, finished, after]) {
        const output = `${result.stdout}${result.stderr}`;
        for (const secret of [sessionToken, accessToken, refreshToken]) {
          expect(output.includes(secret), "CLI output contains a credential").toBe(false);
        }
      }
    } finally {
      await relay?.cleanup();
      auth?.stop();
      await proxy?.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "connect github --no-wait --json offers the sign-in when another worker owns the repository",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-github-oauth-owned-"));
    const sessionToken = fakeAccessToken("e2e-user");
    let poll = "pending";
    let relay: FakeRelay | undefined;
    let auth: FakeSupabaseAuth | undefined;
    let proxy: RecordingProxy | undefined;
    const takeovers: unknown[] = [];
    try {
      relay = new FakeRelay({
        token: `drt_e2e${crypto.randomUUID().replace(/-/g, "")}`,
        accessToken: sessionToken,
        capabilities: { githubUserTokens: true },
        connectActions: (action, body) => {
          if (body.takeover) takeovers.push(body.takeover);
          switch (action) {
            case "verify-github-repos":
              return {
                status: 409,
                body: {
                  error: "owned by another worker",
                  code: "registration_owned_by_other_worker",
                  conflicts: [
                    {
                      kind: "repo",
                      key: "acme/app",
                      ownerWorkerId: "wkr_first",
                      ownerLabel: "first-host",
                      lastSeenAt: Date.now(),
                    },
                  ],
                },
              };
            case "github-oauth-start":
              return { body: { authorizeUrl: AUTHORIZE_URL, expiresAt: Date.now() + 600_000 } };
            case "github-oauth-poll":
              return { body: { status: poll } };
            case "github-oauth-token":
              return {
                body: {
                  accessToken: "ghu_e2e_owned",
                  expiresAt: Date.now() + 8 * 3_600_000,
                  refreshToken: "ghr_e2e_owned",
                  refreshTokenExpiresAt: Date.now() + 182 * 24 * 3_600_000,
                  login: "octocat",
                  userId: 583231,
                },
              };
            default:
              return undefined;
          }
        },
      });
      auth = new FakeSupabaseAuth(sessionToken);
      proxy = await startRecordingProxy();
      const env: Record<string, string> = {
        ...isolatedEnvironment(root),
        ...proxyEnvironment(proxy.url),
        WORKER_RELAY_URL: relay.url,
        E2E_SUPABASE_URL: auth.url,
        BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD}`,
        // Doctor asks the agent for its sign-in: never the contributor's own CLI.
        CLAUDE_CODE_CLI_PATH: stubHarness(root, "claude"),
      };
      const workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(
        join(workspaceDir, "workspace.toml"),
        [
          "[defaults]",
          'tracker = "markdown"',
          "",
          "[[repos]]",
          'name = "app"',
          'remote = "git@github.com:acme/app.git"',
          "",
        ].join("\n"),
      );
      storeSession(join(workspaceDir, "state", "code", ".auth-session.json"), {
        accessToken: sessionToken,
        refreshToken: "e2e-session-refresh",
      });
      const connect = (flag: string) =>
        command(
          [process.execPath, cliPath, "worker", "connect", "github", flag, "--json"],
          root,
          env,
        );
      const conflict = {
        code: "registration_owned_by_other_worker",
        conflicts: [{ kind: "repo", key: "acme/app", ownerLabel: "first-host" }],
      };
      const stepIds = (result: CommandResult) => document(result).nextSteps?.map((step) => step.id);

      const started = await connect("--no-wait");
      expect(started.exitCode, started.stderr).toBe(2);
      expect(document(started)).toMatchObject({
        ...conflict,
        target: "github",
        result: "action_required",
        authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
      });
      expect(stepIds(started)).toEqual(["github_authorize", "takeover"]);
      expect(document(started).nextSteps![0]).toMatchObject({ url: AUTHORIZE_URL });

      const waiting = await connect("--status");
      expect(waiting.exitCode, waiting.stderr).toBe(0);
      expect(document(waiting)).toMatchObject({ ...conflict, result: "pending" });
      expect(stepIds(waiting)).toEqual(["github_authorize", "takeover"]);

      poll = "authorized";
      const finished = await connect("--status");
      expect(finished.exitCode, finished.stderr).toBe(0);
      expect(document(finished)).toMatchObject({
        ...conflict,
        result: "connected",
        credential: { kind: "oauth" },
        login: "octocat",
      });
      expect((document(finished).warnings as string[])[0]).toContain("owned by another worker");
      expect(stepIds(finished)).toEqual(["takeover"]);
      expect(
        JSON.parse(readFileSync(join(workspaceDir, "credentials", "github.json"), "utf8")),
      ).toMatchObject({ login: "octocat" });

      expect(takeovers).toEqual([]);
      expect(proxy.requests()).toEqual([]);
    } finally {
      await relay?.cleanup();
      auth?.stop();
      await proxy?.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);

/** A GitHub Issues-only workspace signed in to DevIntern, and the loopback fakes around it. */
async function githubSignInFixture(failCapabilities: number) {
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-github-oauth-capability-"));
  const sessionToken = fakeAccessToken("e2e-user");
  let relay: FakeRelay | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let proxy: RecordingProxy | undefined;
  try {
    relay = new FakeRelay({
      token: `drt_e2e${crypto.randomUUID().replace(/-/g, "")}`,
      accessToken: sessionToken,
      capabilities: { githubUserTokens: true },
      connectActions: (action) => {
        switch (action) {
          case "github-oauth-start":
            return { body: { authorizeUrl: AUTHORIZE_URL, expiresAt: Date.now() + 600_000 } };
          case "github-oauth-poll":
            return { body: { status: "pending" } };
          default:
            return undefined;
        }
      },
    });
    relay.failCapabilitiesNext(failCapabilities);
    auth = new FakeSupabaseAuth(sessionToken);
    proxy = await startRecordingProxy();
    const env: Record<string, string> = {
      ...isolatedEnvironment(root),
      ...proxyEnvironment(proxy.url),
      WORKER_RELAY_URL: relay.url,
      E2E_SUPABASE_URL: auth.url,
      BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD}`,
      // Doctor asks the agent for its sign-in: never the contributor's own CLI.
      CLAUDE_CODE_CLI_PATH: stubHarness(root, "claude"),
    };
    const workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      [
        "[defaults]",
        'tracker = "github"',
        'task_query = "is:open label:devintern"',
        "",
        "[[repos]]",
        'name = "app"',
        'remote = "git@bitbucket.org:acme/app.git"',
        "",
      ].join("\n"),
    );
    writeFileSync(join(workspaceDir, ".env"), "TASK_TRACKER=github\nGITHUB_REPO=acme/issues\n", {
      mode: 0o600,
    });
    storeSession(join(workspaceDir, "state", "code", ".auth-session.json"), {
      accessToken: sessionToken,
      refreshToken: "e2e-session-refresh",
    });
    const connect = (args: string[]) =>
      command([process.execPath, cliPath, "worker", "connect", "github", ...args], root, env);
    return {
      relay,
      proxy,
      root,
      connect,
      cleanup: async () => {
        await relay?.cleanup();
        auth?.stop();
        await proxy?.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await relay?.cleanup();
    auth?.stop();
    await proxy?.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

test.skipIf(!existsSync(cliPath))(
  "connect github retries a failed sign-in capability check and starts the sign-in",
  async () => {
    const fixture = await githubSignInFixture(1);
    try {
      const started = await fixture.connect(["--no-wait", "--json"]);
      expect(started.exitCode, started.stderr).toBe(2);
      expect(document(started)).toMatchObject({
        target: "github",
        result: "action_required",
        authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
      });
      expect(document(started).nextSteps?.[0]).toMatchObject({
        id: "github_authorize",
        url: AUTHORIZE_URL,
      });
      expect(
        fixture.relay.received.filter((request) => request === "GET /v1/capabilities"),
      ).toHaveLength(2);
      expect(fixture.proxy.requests()).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "connect github reports action_required when the capability check stays unavailable",
  async () => {
    const fixture = await githubSignInFixture(Number.POSITIVE_INFINITY);
    try {
      const started = await fixture.connect(["--no-wait", "--json"]);
      expect(started.exitCode, started.stderr).toBe(2);
      expect(document(started)).toMatchObject({
        target: "github",
        result: "action_required",
        code: "github_oauth_unknown",
      });
      expect((document(started).warnings as string[])[0]).toContain(
        "Could not check whether this relay offers GitHub sign-in",
      );
      expect(document(started).nextSteps?.[0]).toMatchObject({ id: "github_authorize" });
      expect(document(started).nextSteps?.[0]?.command).toContain("--no-wait --json");
      expect(
        fixture.relay.connectRequests.filter((r) => r.action === "github-oauth-start"),
      ).toEqual([]);

      // A pending sign-in turns the next step into the --status command.
      const pending = await githubSignInFixture(0);
      try {
        expect((await pending.connect(["--no-wait", "--json"])).exitCode).toBe(2);
        pending.relay.failCapabilitiesNext(Number.POSITIVE_INFINITY);
        const after = await pending.connect(["--takeover", "--json"]);
        expect(after.exitCode, after.stderr).toBe(2);
        expect(document(after)).toMatchObject({
          target: "github",
          result: "action_required",
          code: "github_oauth_unknown",
        });
        expect(document(after).nextSteps?.[0]).toMatchObject({ id: "github_authorize" });
        expect(document(after).nextSteps?.[0]?.command).toContain("--status --json");
        expect(document(after).nextSteps?.[0]?.url).toBeUndefined();
      } finally {
        await pending.cleanup();
      }
      expect(fixture.proxy.requests()).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  },
  120_000,
);
