/**
 * `worker login --complete --json` pairing the relay, through the real `--json`
 * console redirect of the login command and the real `worker connect --json`
 * redirect. The two used to call each other until the stack overflowed.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { runLoginCommand } from "../src/lib/account/cli";
import { runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import { runWorkerSignInFollowUp } from "../src/lib/init/worker-sign-in-followup";
import { resetGitHubOAuthAvailability } from "../src/lib/relay/github-oauth";

const RELAY_URL = "https://relay.test";
const INSTALL_URL = "https://github.com/apps/devintern-ai/installations/new?state=abc";
const WORKER_ID = `wkr_${"ab".repeat(16)}`;

/** A relay that registers the worker (reporting `conflicts`) and begins a browser pairing. */
function relayFetch(conflicts: unknown[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/v1/worker/register")) {
      return Response.json({
        worker: { workerId: WORKER_ID, label: "this-worker" },
        created: true,
        cursor: 0,
        claimed: [],
        conflicts,
      });
    }
    const body = init?.body ? (JSON.parse(String(init.body)) as { action?: string }) : null;
    if (body?.action === "issue-token") {
      return Response.json({
        customerId: "user_1",
        licenseSource: "solo-automation",
        relayToken: "drt_test",
      });
    }
    if (body?.action === "begin-github-pairing") {
      return Response.json({
        customerId: "user_1",
        installUrl: INSTALL_URL,
        pairingStatusUrl: `${RELAY_URL}/v1/github/pairings/pair-123`,
        expiresAt: Date.now() + 600_000,
      });
    }
    return Response.json({ error: `unsupported action: ${body?.action}` }, { status: 400 });
  }) as typeof fetch;
}

class Exited extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

describe("worker login --complete --json with relay pairing", () => {
  const original = { ...console };
  const savedWorkspaceDir = process.env.DEVINTERN_WORKSPACE_DIR;
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "devintern-login-json-relay-"));
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      '[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
    );
    process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
    resetGitHubOAuthAvailability();
  });

  afterEach(() => {
    resetGitHubOAuthAvailability();
    Object.assign(console, {
      log: original.log,
      info: original.info,
      warn: original.warn,
      debug: original.debug,
      error: original.error,
    });
    if (savedWorkspaceDir === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
    else process.env.DEVINTERN_WORKSPACE_DIR = savedWorkspaceDir;
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  async function login(conflicts: unknown[]) {
    const stderr: string[] = [];
    let stdout = "";
    console.error = (...values: unknown[]) => {
      stderr.push(values.join(" "));
    };
    const exit = spyOn(process, "exit").mockImplementation(((code: number) => {
      throw new Exited(code);
    }) as typeof process.exit);
    const write = spyOn(process.stdout, "write").mockImplementation(((
      text: string,
      callback?: () => void,
    ) => {
      stdout += text;
      callback?.();
      return true;
    }) as typeof process.stdout.write);
    let code: number | undefined;
    try {
      await runLoginCommand(
        ["devintern", "worker", "login", "--complete", "--json"],
        workspaceDir,
        "devintern worker login",
        {
          completePendingLogin: async () => ({
            id: "user_1",
            email: "dev@example.invalid",
            createdAt: "2026-01-01T00:00:00Z",
            accessToken: "supa-access",
          }),
          afterSignIn: async (ctx) => ({
            ...(await runWorkerSignInFollowUp(
              { ...ctx, workspaceDir, configPath: join(workspaceDir, "workspace.toml") },
              {
                countReadyTasks: async () => undefined,
                connect: (args, deps) =>
                  runWorkerConnectCommand(args, {
                    ...deps,
                    cwd: workspaceDir,
                    relayUrl: RELAY_URL,
                    fetchImpl: relayFetch(conflicts),
                    getAccessToken: async () => "supa-access",
                  }),
              },
            )),
          }),
        },
      );
    } catch (error) {
      if (!(error instanceof Exited)) throw error;
      code = error.code;
    } finally {
      write.mockRestore();
      exit.mockRestore();
    }
    // JSON.parse also proves that nothing but the document reached stdout.
    return { code, stderr, document: JSON.parse(stdout) as Record<string, unknown> };
  }

  test("a pairing that starts is reported, with its output on stderr once per line", async () => {
    const { code, stderr, document } = await login([]);

    expect(code).toBe(0);
    expect(document).toMatchObject({
      schema: "devintern.login",
      result: "signed_in",
      relay: { schema: "devintern.worker-connect", result: "pending" },
    });
    expect(JSON.stringify(document)).not.toContain("call stack");
    expect(stderr.filter((line) => line.includes("Pairing the DevIntern relay"))).toHaveLength(1);
    expect(
      stderr.filter((line) => line.includes(`Relay worker: this-worker (${WORKER_ID})`)),
    ).toHaveLength(1);
    expect(stderr.filter((line) => line.includes("GitHub pairing started."))).toHaveLength(1);
  });

  test("a connected GitHub pairing keeps the conflict warning and takeover step", async () => {
    writeFileSync(join(workspaceDir, ".env"), "GITHUB_TOKEN=ghp_e2e_conflict\n", { mode: 0o600 });
    const previousToken = process.env.GITHUB_TOKEN;
    try {
      const { code, document } = await login([
        {
          kind: "repo",
          key: "acme/app",
          ownerWorkerId: `wkr_${"cd".repeat(16)}`,
          ownerLabel: "other-box",
          lastSeenAt: Date.now(),
        },
      ]);

      expect(code).toBe(0);
      expect(document).toMatchObject({
        result: "signed_in",
        relay: {
          result: "connected",
          targets: [
            {
              target: "github",
              result: "connected",
              code: "registration_owned_by_other_worker",
              conflicts: [{ kind: "repo", key: "acme/app", ownerLabel: "other-box" }],
            },
          ],
        },
      });
      const { relay, nextSteps } = document as {
        relay: { targets: Array<{ warnings?: string[] }>; nextSteps?: Array<{ id: string }> };
        nextSteps?: Array<{ id: string; command: string }>;
      };
      expect(relay.targets[0]?.warnings?.[0]).toContain("another worker");
      expect(nextSteps?.[0]?.id).toBe("takeover");
      expect(nextSteps?.[0]?.command).toContain("--takeover");
    } finally {
      if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousToken;
    }
  });

  test("an ownership conflict without a credential reports github_oauth_unknown with its steps", async () => {
    const { code, stderr, document } = await login([
      {
        kind: "repo",
        key: "acme/app",
        ownerWorkerId: `wkr_${"cd".repeat(16)}`,
        ownerLabel: "other-box",
        lastSeenAt: Date.now(),
      },
    ]);

    expect(code).toBe(0);
    expect(document).toMatchObject({
      result: "signed_in",
      relay: {
        result: "action_required",
        targets: [
          {
            target: "github",
            result: "action_required",
            code: "github_oauth_unknown",
            conflicts: [{ kind: "repo", key: "acme/app", ownerLabel: "other-box" }],
          },
        ],
      },
    });
    const { relay, nextSteps } = document as {
      relay: { nextSteps: Array<{ id: string; command: string }> };
      nextSteps: Array<{ id: string; command: string }>;
    };
    expect(nextSteps).toEqual(relay.nextSteps);
    expect(nextSteps.map((step) => step.id)).toEqual(["github_authorize", "takeover"]);
    expect(nextSteps[1]?.command).toContain("--takeover");
    expect(JSON.stringify(document)).not.toContain("call stack");
    expect(stderr.filter((line) => line.includes('served by worker "other-box"'))).toHaveLength(1);
  });
});
