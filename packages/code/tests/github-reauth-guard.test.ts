/**
 * A stored GitHub connection that needs re-authorization stops work on a
 * GitHub repository before the agent, a commit author or a push is involved.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  GitHubTokenError,
  loadGitHubOAuthCredential,
  saveGitHubOAuthCredential,
} from "@devintern/task-trackers";
import type { GitHubOAuthCredential } from "@devintern/task-trackers";

import {
  assertGitHubConnectionUsable,
  storedGitHubReauthError,
} from "../src/lib/code-host/github/reauth-guard";
// oxlint-disable-next-line import/no-namespace -- spyOn needs the module namespace to stub the relay refresh
import * as relayToken from "../src/lib/relay/github-oauth-token";
import { RunStore } from "../src/lib/state/run-recorder";
import { taggedOutcomeClass } from "../src/lib/state/run-outcome";
import { executeGitCommand } from "../src/lib/utils/git-exec";
import {
  commitIdentityEnv,
  FALLBACK_COMMIT_IDENTITY,
  setCommitIdentityDepsForTests,
} from "../src/lib/utils/git-identity";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { createFleetTaskExecutor } from "../src/lib/workspace/fleet-executor";
import type { RepoManagerLike } from "../src/lib/workspace/fleet-executor";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { RoutingSkipStore } from "../src/lib/workspace/state";

const REMOTE = "https://github.com/acme/widgets.git";
const HINT =
  "GitHub authorization expired or was revoked. Run `devintern worker connect github` to authorize again.";

let workspaceDir: string;
const savedEnv: Record<string, string | undefined> = {};
const CLEARED = [
  "GITHUB_TOKEN",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
  "DEVINTERN_WORKSPACE_DIR",
  "DEVINTERN_WORKSPACE_TEAM",
  "DEVINTERN_WORKSPACE_REPO",
  "DEVINTERN_GITHUB_CREDENTIAL_TEAM",
  "DEVINTERN_GITHUB_OAUTH",
];

function credential(overrides: Partial<GitHubOAuthCredential> = {}): GitHubOAuthCredential {
  return {
    version: 1,
    accessToken: "ghu_stored_access_token",
    refreshToken: "ghr_stored_refresh_token",
    expiresAt: Date.now() + 8 * 60 * 60 * 1000,
    userId: 7,
    login: "octocat",
    clientId: "Iv1.test",
    ...overrides,
  };
}

function env(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return { DEVINTERN_WORKSPACE_DIR: workspaceDir, ...extra };
}

async function connect(overrides: Partial<GitHubOAuthCredential> = {}): Promise<void> {
  await saveGitHubOAuthCredential(credential(overrides), { workspaceDir });
}

/** Make the relay answer every refresh with `code`. */
function refuseRefresh(status: number, code: string) {
  return spyOn(relayToken, "createRelayGitHubRefresh").mockReturnValue(async () => {
    throw new GitHubTokenError(status, code);
  });
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "devintern-github-reauth-"));
  for (const key of CLEARED) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
});

afterEach(() => {
  for (const key of CLEARED) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe("preflight", () => {
  test("fails on a persisted needsReauth, as an environment problem", async () => {
    await connect({ needsReauth: true });
    const error: unknown = await assertGitHubConnectionUsable(REMOTE, env()).catch(
      (caught: unknown) => caught,
    );
    expect((error as Error | undefined)?.message).toBe(HINT);
    expect(taggedOutcomeClass(error)).toBe("environment");
  });

  test("passes on a transient refresh failure", async () => {
    await connect({ expiresAt: Date.now() - 1000 });
    const spy = refuseRefresh(503, "relay_unavailable");
    try {
      await assertGitHubConnectionUsable(REMOTE, env());
    } finally {
      spy.mockRestore();
    }
  });

  test("ignores other code hosts", async () => {
    await connect({ needsReauth: true });
    await assertGitHubConnectionUsable("https://gitlab.com/acme/widgets.git", env());
    await assertGitHubConnectionUsable("https://bitbucket.org/acme/widgets.git", env());
  });

  test("an explicit token or a GitHub App keeps its precedence", async () => {
    await connect({ needsReauth: true });
    expect(storedGitHubReauthError(env({ GITHUB_TOKEN: "ghp_explicit" }))).toBeUndefined();
    expect(
      storedGitHubReauthError(env({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_BASE64: "a2V5" })),
    ).toBeUndefined();
  });
});

describe("worker task run", () => {
  const cases = [
    { name: "persisted needsReauth", overrides: { needsReauth: true }, code: undefined },
    {
      name: "refresh refused with reauth_required",
      overrides: { expiresAt: Date.now() - 1000 },
      code: "reauth_required",
    },
    {
      name: "refresh refused with bad_refresh_token",
      overrides: { expiresAt: Date.now() - 1000 },
      code: "bad_refresh_token",
    },
  ];
  for (const { name, overrides, code } of cases) {
    test(`${name}: fails before any git work or agent run`, async () => {
      await connect(overrides);
      const config = parseWorkspaceConfig(`
[workspace]

[defaults]
tracker = "jira"
task_query = "project = PROJ"

[[repos]]
name = "widgets"
remote = "${REMOTE}"
`);
      const calls: string[] = [];
      const record = (call: string) => async () => {
        calls.push(call);
        return "";
      };
      const repoManager: RepoManagerLike = {
        ensureBareClone: record("clone"),
        fetch: async () => {
          calls.push("fetch");
        },
        ensureBaseWorktree: record("base"),
        ensurePrJobWorktree: record("pr-job"),
        createTaskWorktree: record("worktree"),
        removeTaskWorktree: async () => {},
        sweepStaleWorktrees: async () => [],
      };
      mkdirSync(join(workspaceDir, "state"), { recursive: true });
      const skips = new RoutingSkipStore(workspaceDbPath(workspaceDir));
      const spy = code ? refuseRefresh(400, code) : undefined;
      const logged: string[] = [];
      const errorLog = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
      try {
        const execute = createFleetTaskExecutor({
          config,
          workspaceDir,
          skips,
          repoManager,
          isHarnessExhausted: () => false,
          runTask: async () => {
            calls.push("agent");
            return true;
          },
        });
        expect(await execute("PROJ-1", { key: "PROJ-1", labels: [], components: [] })).toBe(false);
      } finally {
        errorLog.mockRestore();
        spy?.mockRestore();
        skips.close();
      }

      expect(calls).toEqual([]);
      expect(logged.join("\n")).toContain(HINT);
      expect(loadGitHubOAuthCredential({ workspaceDir })?.needsReauth).toBe(true);
      const runs = new RunStore(workspaceDbPath(workspaceDir));
      try {
        const [run] = runs.listRuns({ taskKey: "PROJ-1" });
        expect(run?.status).toBe("failed");
        expect(run?.outcomeReason).toContain(HINT);
        expect(run?.outcomeClass).toBe("environment");
      } finally {
        runs.close();
      }
    });
  }
});

describe("git", () => {
  let repo: string;

  function init(remote: string): void {
    repo = join(workspaceDir, "checkout");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo });
    writeFileSync(join(repo, "file"), "x");
  }

  for (const args of [
    ["push", "origin", "HEAD"],
    ["fetch", "origin"],
    ["ls-remote", "--heads", "origin", "main"],
    ["clone", REMOTE, "elsewhere"],
  ]) {
    test(`${args[0]} against github.com is refused before git runs`, async () => {
      init(REMOTE);
      await connect({ needsReauth: true });
      expect(await executeGitCommand(args, { cwd: repo, timeoutMs: 5000 })).toEqual({
        success: false,
        output: "",
        error: HINT,
      });
    });
  }

  test("a remote on another host is not refused", async () => {
    const bare = join(workspaceDir, "bare.git");
    execFileSync("git", ["init", "-q", "--bare", bare]);
    init(bare);
    await connect({ needsReauth: true });
    expect((await executeGitCommand(["fetch", "origin"], { cwd: repo })).success).toBe(true);
  });

  describe("commit identity", () => {
    // No identity from the host's environment or config.
    const bareEnv = (): NodeJS.ProcessEnv => ({
      PATH: process.env.PATH,
      HOME: workspaceDir,
      GIT_CONFIG_NOSYSTEM: "1",
      DEVINTERN_WORKSPACE_DIR: workspaceDir,
    });
    afterEach(() => setCommitIdentityDepsForTests());

    test("no placeholder author for a connection that needs re-authorization", async () => {
      init(REMOTE);
      await connect({ needsReauth: true });
      setCommitIdentityDepsForTests({ warn: () => {} });
      expect(await commitIdentityEnv(["commit"], repo, bareEnv())).toBeUndefined();
    });

    test("the placeholder still applies without a stored connection", async () => {
      init(REMOTE);
      setCommitIdentityDepsForTests({ warn: () => {} });
      expect((await commitIdentityEnv(["commit"], repo, bareEnv()))?.GIT_AUTHOR_NAME).toBe(
        FALLBACK_COMMIT_IDENTITY.name,
      );
    });
  });
});
