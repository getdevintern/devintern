/**
 * A provider network block (HTTP 403) defers the job: no retry attempt, no
 * escalation, failover to the next harness, and recovery without a restart.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getHarness, ProviderBlockedError } from "@devintern/agent-harness";
import { execFileSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { CiFailureWatcherAcquirer, runCiFixViaCli } from "../src/lib/acquirers/ci-failure-watcher";
import { runAutoMergeViaCli } from "../src/lib/acquirers/auto-merge-cli";
import { runResolveConflictsViaCli } from "../src/lib/acquirers/review-cli";
import type { AutoMergePolicy } from "../src/lib/review/auto-merge";
import { createGitHubCiProvider } from "../src/lib/code-host/github/ci-provider";
import type { CiFailureWatcherGitHub } from "../src/lib/code-host/github/ci-provider";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { runAgentHarnessToFixGitHook } from "../src/lib/agent/git-hook-fixer";
import { runAgent } from "../src/lib/review/address";
import { runAgentPrompt } from "../src/lib/review/auto-review-loop";
import { runAgentHarnessForReview } from "../src/lib/webhook/agent-review";
import { runtime } from "../src/lib/webhook/runtime";
import { WorkerState } from "../src/lib/state/worker-state";
import { resetWorkerFailover, startWorkerFailover } from "../src/lib/worker/failover";
import { providerBlockedMessage } from "../src/lib/worker/harness-block";
import {
  PROVIDER_BLOCK_COOLDOWN_MS,
  PROVIDER_BLOCKED_REASON,
} from "../src/lib/worker/failover-types";
import { runWithFailover } from "../src/lib/worker/failover-run";
import { PROVIDER_BLOCKED_EXIT_CODE } from "../src/lib/worker/usage-limit-protocol";

const BLOCKED =
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this " +
  "request came from isn't allowed";

let dir: string;
let clock: number;
const originalArgv1 = process.argv[1];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "provider-block-"));
  clock = Date.now();
});

afterEach(() => {
  resetWorkerFailover();
  process.argv[1] = originalArgv1!;
  rmSync(dir, { recursive: true, force: true });
});

function startFailover(raw: string, log: string[] = []) {
  return startWorkerFailover({
    checkInstalled: false,
    sandboxName: "none",
    raw,
    now: () => clock,
    log: (message) => log.push(message),
  });
}

/** A child that exits with the code named for its harness, recording each spawn. */
function spawner(codes: Record<string, number>) {
  const spawned: string[] = [];
  const spawn = async (env: Record<string, string | undefined>) => {
    spawned.push(env.AGENT_HARNESS!);
    return codes[env.AGENT_HARNESS!] ?? 0;
  };
  return { spawned, spawn };
}

/** A fake Claude Code whose run ends with the network refusal. */
function blockedAgent(): string {
  const agent = join(dir, "claude");
  const result = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: 403,
    session_id: "s",
    result: BLOCKED,
  });
  writeFileSync(agent, `#!/bin/sh\ncat <<'END'\n${result}\nEND\nexit 1\n`);
  chmodSync(agent, 0o755);
  return agent;
}

describe("provider network block", () => {
  test("moves to the next harness in the chain", async () => {
    await startFailover("claude-code,codex");
    const { spawned, spawn } = spawner({ "claude-code": PROVIDER_BLOCKED_EXIT_CODE });

    expect(await runWithFailover(spawn, {})).toBe("ok");
    expect(spawned).toEqual(["claude-code", "codex"]);
  });

  test("waits between tries and recovers without a restart", async () => {
    const log: string[] = [];
    await startFailover("claude-code", log);
    const codes = { "claude-code": PROVIDER_BLOCKED_EXIT_CODE };
    const { spawned, spawn } = spawner(codes);

    expect(await runWithFailover(spawn, {})).toBe("deferred");
    expect(log.join("\n")).toContain("check your VPN, proxy or region");
    expect(providerBlockedMessage({})).toBe(PROVIDER_BLOCKED_REASON);
    expect(await runWithFailover(spawn, {})).toBe("deferred");
    expect(spawned).toHaveLength(1);

    clock += PROVIDER_BLOCK_COOLDOWN_MS + 1;
    codes["claude-code"] = 0;
    expect(await runWithFailover(spawn, {})).toBe("ok");
    expect(spawned).toHaveLength(2);
    expect(providerBlockedMessage({})).toBeUndefined();
  });

  test("holds a pinned job without spawning it again", async () => {
    await startFailover("claude-code,codex");
    const { spawned, spawn } = spawner({ "claude-code": PROVIDER_BLOCKED_EXIT_CODE });

    for (let i = 0; i < 2; i++) {
      expect(await runWithFailover(spawn, {}, { harnessPin: "claude-code" })).toBe("deferred");
    }
    expect(spawned).toEqual(["claude-code"]);
  });

  test.each([
    ["a blocked CI fix uses no attempt and posts nothing", PROVIDER_BLOCKED_EXIT_CODE, 0],
    ["an ordinary exit 1 still counts as an attempt", 1, 3],
  ])("%s", async (_name, exitCode, attempts) => {
    await startFailover("claude-code");
    const calls = join(dir, "calls.txt");
    const script = join(dir, "child.ts");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(calls)}, "x");
process.exit(${exitCode});
`,
    );
    process.argv[1] = script;

    const dbPath = join(dir, "queue.db");
    const workerState = new WorkerState(dbPath);
    const queue = new WebhookQueue({ dbPath });
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
    let head = 0;
    const comments: string[] = [];
    const github: CiFailureWatcherGitHub = {
      fetchPr: async () => ({
        data: { state: "open", head: { sha: String(head).repeat(40), repo: null } },
        notModified: false,
      }),
      fetchWorkflowRuns: async () => ({
        data: [{ id: head, name: "ci", status: "completed", conclusion: "failure" }],
        notModified: false,
      }),
      fetchCommitStatus: async () => ({
        data: { state: "pending", total_count: 0, statuses: [] },
        notModified: false,
      }),
      fetchFailingJobLogs: async () => null,
      postComment: async (_repo, _number, body) => {
        comments.push(body);
      },
    };
    const acquirer = new CiFailureWatcherAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      provider: createGitHubCiProvider(github),
      fixPr: (repo, number) => runCiFixViaCli(repo, number, join(dir, "feedback.json")),
      settleCiFixRun: () => {},
      maxAttempts: 3,
      verbose: false,
    });

    try {
      // Without a block each attempt needs a new head; a deferral retries as is.
      for (head = 1; head <= 3; head++) {
        await acquirer.tick();
        clock += 60 * 60 * 1000;
      }
      expect(readFileSync(calls, "utf8")).toBe("xxx");
      const state = workerState.getCiFixState("acme/widgets", 42);
      expect(state.consecutiveFailures).toBe(attempts);
      if (attempts === 0) {
        expect(comments).toEqual([]);
        expect(state.escalatedSha).toBeUndefined();
      }
    } finally {
      workerState.close();
      queue.close();
    }
  });

  test.each([
    [
      "conflict resolution",
      (entrypoint: string) =>
        runResolveConflictsViaCli("acme/widgets", 7, {
          entrypoint,
          harnessPin: "claude-code",
          env: { ...process.env },
        }),
    ],
    [
      "auto-merge review",
      (entrypoint: string) =>
        runAutoMergeViaCli("acme/widgets", 7, {
          entrypoint,
          harnessPin: "claude-code",
          expectedHeadSha: "abc123",
          policy: {
            method: "squash",
            review: true,
            safePaths: [],
            denyPaths: [],
          } as unknown as AutoMergePolicy,
          env: { ...process.env },
        }),
    ],
  ])("a pinned %s waits out the block, then runs again", async (_name, run) => {
    const failover = await startFailover("claude-code,codex");
    const calls = join(dir, "calls.txt");
    const script = join(dir, "child.ts");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(calls)}, process.env.AGENT_HARNESS + "\\n");
process.exit(${PROVIDER_BLOCKED_EXIT_CODE});
`,
    );
    const deferred = {
      outcome: "deferred",
      message: expect.stringContaining(PROVIDER_BLOCKED_REASON),
      retryAt: clock + PROVIDER_BLOCK_COOLDOWN_MS,
    };

    expect(await run(script)).toMatchObject(deferred);
    // Held for the same window without starting a child.
    expect(await run(script)).toMatchObject(deferred);
    expect(readFileSync(calls, "utf8")).toBe("claude-code\n");
    expect(failover.windows()).toEqual({});

    clock += PROVIDER_BLOCK_COOLDOWN_MS + 1;
    expect(await run(script)).toMatchObject({ outcome: "deferred" });
    expect(readFileSync(calls, "utf8")).toBe("claude-code\nclaude-code\n");
  });

  test.each([
    [
      "the feedback run",
      async (path: string) => {
        const saved = { ...process.env };
        process.env.AGENT_HARNESS = "claude-code";
        process.env.CLAUDE_CLI_PATH = path;
        try {
          return await runAgent("prompt", dir, false);
        } finally {
          process.env.AGENT_HARNESS = saved.AGENT_HARNESS;
          process.env.CLAUDE_CLI_PATH = saved.CLAUDE_CLI_PATH;
          if (saved.AGENT_HARNESS === undefined) delete process.env.AGENT_HARNESS;
          if (saved.CLAUDE_CLI_PATH === undefined) delete process.env.CLAUDE_CLI_PATH;
        }
      },
    ],
    [
      "a review or verify pass",
      (path: string) => runAgentPrompt("prompt", dir, getHarness("claude-code")!, path),
    ],
    [
      "a git hook fix",
      (path: string) =>
        runAgentHarnessToFixGitHook("commit", getHarness("claude-code")!, path, 5, {
          cwd: dir,
          hookError: "lint failed",
        }),
    ],
  ])("%s raises the block", async (_name, run) => {
    await expect(run(blockedAgent())).rejects.toBeInstanceOf(ProviderBlockedError);
  });

  test("an in-process webhook review reports the block", async () => {
    const previous = process.env.CLAUDE_CLI_PATH;
    process.env.CLAUDE_CLI_PATH = blockedAgent();
    try {
      await startFailover("claude-code");
      runtime.failover = null;
      const promptFile = join(dir, "prompt.md");
      writeFileSync(promptFile, "Address the feedback.");

      const result = await runAgentHarnessForReview(promptFile, dir);

      expect(result.providerBlocked).toBeInstanceOf(ProviderBlockedError);
    } finally {
      runtime.failover = null;
      if (previous === undefined) delete process.env.CLAUDE_CLI_PATH;
      else process.env.CLAUDE_CLI_PATH = previous;
    }
  });

  test.each([
    ["the first session", false],
    ["the retry of a plan-only session", true],
  ])(
    "a task run's worker child exits with the block code: %s",
    async (_name, planFirst) => {
      const agent = blockedAgent();
      if (planFirst) {
        const plan = JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "s",
          result: `I've created a plan for the requested change. ${"It covers each step in order. ".repeat(12)}`,
        });
        const [shebang, ...blocked] = readFileSync(agent, "utf8").split("\n");
        const marker = join(dir, "planned");
        const planned = `if [ ! -e '${marker}' ]; then\ntouch '${marker}'\ncat <<'END'\n${plan}\nEND\nexit 0\nfi`;
        writeFileSync(agent, [shebang, planned, ...blocked].join("\n"));
      }
      const repo = join(dir, "repo");
      mkdirSync(repo);
      writeFileSync(join(repo, "task.md"), "# Task\n\nDo the thing.\n");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
      git("init", "-q", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      git("config", "commit.gpgsign", "false");
      git("add", "task.md");
      git("commit", "-q", "-m", "base");

      const child = Bun.spawn({
        cmd: [
          process.execPath,
          join(__dirname, "..", "src", "index.ts"),
          "./task.md",
          "--skip-clarity-check",
          "--agent-path",
          agent,
        ],
        cwd: repo,
        env: {
          ...process.env,
          AGENT_HARNESS: "claude-code",
          DEVINTERN_WORKER_CHILD: "1",
          // CI counts as automated, which would stop the run at the license gate.
          DEVINTERN_SKIP_LICENSE_CHECK: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      const output = `${stdout}${stderr}`;
      expect(output.includes("Re-running to execute the plan")).toBe(planFirst);
      expect(output).toContain("refused the network");
      expect(output).not.toContain("Plan implementation failed");
      expect(code).toBe(PROVIDER_BLOCKED_EXIT_CODE);
    },
    40000,
  );
});
