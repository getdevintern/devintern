/**
 * `devintern worker login --complete --json` on a workspace with a GitHub
 * repository, fully offline: the built CLI finishes the sign-in against
 * `FakeSupabaseAuth` and pairs the repository against `FakeRelay`. The login
 * document carries the pairing result, and the pairing's text goes to stderr.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { FAKE_RELAY_WORKER_ID, FakeRelay } from "../../helpers/fake-relay";
import type { FakeRelayOwnershipConflict } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { command } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";

const SUPABASE_PRELOAD = resolve(import.meta.dir, "../../helpers/supabase-redirect-preload.cjs");
const INSTALL_URL = "https://github.com/apps/devintern-ai/installations/new?state=e2e";

interface LoginDocument {
  result: string;
  relay: { result: string; nextSteps?: Array<{ id: string; command: string }> };
  nextSteps?: Array<{ id: string; command: string }>;
}

/** Sign in with `--no-wait` and `--complete`, and return the completing run. */
async function completeLogin(conflicts: FakeRelayOwnershipConflict[]) {
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-login-relay-"));
  const sessionToken = fakeAccessToken("e2e-user");
  const code = crypto.randomUUID();
  let relay: FakeRelay | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let proxy: RecordingProxy | undefined;
  try {
    relay = new FakeRelay({
      token: `drt_e2e${crypto.randomUUID().replace(/-/g, "")}`,
      accessToken: sessionToken,
      capabilities: {},
      connectActions: (action) => {
        switch (action) {
          case "verify-github-repos":
            return { status: 400, body: { error: "unsupported action: verify-github-repos" } };
          case "begin-github-pairing":
            return {
              body: {
                customerId: "e2e-customer",
                licenseSource: "e2e",
                installUrl: INSTALL_URL,
                pairingStatusUrl: `${relay!.url}/v1/github/pairings/pair-e2e`,
                expiresAt: Date.now() + 600_000,
              },
            };
          default:
            return undefined;
        }
      },
    });
    relay.scriptRegistrationConflicts(conflicts);
    auth = new FakeSupabaseAuth(sessionToken);
    auth.allowCodeExchange(code);
    proxy = await startRecordingProxy();
    const env: Record<string, string> = {
      ...isolatedEnvironment(root),
      ...proxyEnvironment(proxy.url),
      WORKER_RELAY_URL: relay.url,
      E2E_SUPABASE_URL: auth.url,
      BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD}`,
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
    const login = (args: string[]) =>
      command([process.execPath, cliPath, "worker", "login", ...args], root, env);

    const started = await login(["github", "--no-wait", "--json"]);
    expect(started.exitCode, started.stderr).toBe(0);
    const completed = await login(["--complete", `code=${code}`, "--json"]);
    expect(completed.exitCode, completed.stdout + completed.stderr).toBe(0);
    expect(proxy.requests()).toEqual([]);
    expect(completed.stdout + completed.stderr).not.toContain("call stack");
    return {
      // JSON.parse rejects anything on stdout besides the one document.
      document: JSON.parse(completed.stdout) as LoginDocument,
      stderrLines: completed.stderr.split("\n"),
    };
  } finally {
    await relay?.cleanup();
    auth?.stop();
    await proxy?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const count = (lines: string[], text: string) => lines.filter((line) => line.includes(text)).length;

test.skipIf(!existsSync(cliPath))(
  "worker login --complete --json reports the relay pairing it started",
  async () => {
    const { document, stderrLines } = await completeLogin([]);
    expect(document).toMatchObject({
      result: "signed_in",
      relay: {
        schema: "devintern.worker-connect",
        result: "pending",
        targets: [{ target: "github", pairing: { installUrl: INSTALL_URL } }],
      },
    });
    expect(document.nextSteps).toEqual(document.relay.nextSteps);
    expect(count(stderrLines, "Pairing the DevIntern relay")).toBe(1);
    expect(count(stderrLines, `(${FAKE_RELAY_WORKER_ID})`)).toBe(1);
    expect(count(stderrLines, "GitHub pairing started.")).toBe(1);
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker login --complete --json reports an ownership conflict and its takeover step",
  async () => {
    const { document, stderrLines } = await completeLogin([
      {
        kind: "repo",
        key: "acme/app",
        ownerWorkerId: `wkr_${"cd".repeat(16)}`,
        ownerLabel: "other-box",
        lastSeenAt: Date.now(),
      },
    ]);
    expect(document).toMatchObject({
      result: "signed_in",
      relay: {
        result: "failure",
        targets: [
          {
            target: "github",
            code: "registration_owned_by_other_worker",
            conflicts: [{ kind: "repo", key: "acme/app", ownerLabel: "other-box" }],
          },
        ],
      },
    });
    expect(document.nextSteps).toEqual(document.relay.nextSteps);
    expect(document.nextSteps?.[0]?.id).toBe("takeover");
    expect(document.nextSteps?.[0]?.command).toContain("--takeover");
    expect(count(stderrLines, 'served by worker "other-box"')).toBe(1);
  },
  120_000,
);
