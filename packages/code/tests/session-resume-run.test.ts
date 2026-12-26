/**
 * A run a usage limit interrupted records its agent session, and the retry
 * continues that session when harness, directory, and branch still match.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { ProviderBlockedError, UsageLimitError, getHarness } from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";
import { runAgentSession } from "../src/lib/agent/run-harness";
import { runResumableSession } from "../src/lib/agent/session-resume";
import type { SessionResumeRequest } from "../src/lib/agent/session-resume";
import { runContext } from "../src/lib/cli/context";
import type { ProgramOptions } from "../src/lib/cli/program";
import { LockManager } from "../src/lib/lock-manager";
import { RUN_ORIGIN_ENV } from "../src/lib/observability/analytics";
import { deferredSession } from "../src/lib/state/agent-session-record";
import {
  RunStore,
  beginRun,
  endRun,
  getActiveRunContext,
  recordRunBranch,
  resetRunRecorder,
} from "../src/lib/state/run-recorder";
import type { RunMeta } from "../src/lib/state/run-types";
import { resolveSessionPickup } from "../src/lib/state/session-pickup";
import type { SessionPickupDecision } from "../src/lib/state/session-pickup";
import { resolveSessionResume } from "../src/lib/task/deferred-resume";
import { ensureFeatureBranch } from "../src/lib/task/pipeline";
import { finishDeferredRun } from "../src/lib/task/preserve-deferred-work";
import { checkoutLockFileName, checkoutLocksDir } from "../src/lib/task/ticket-lock";
import { Utils } from "../src/lib/utils";
import { RepoManager } from "../src/lib/workspace/repo-manager";
import type { RepoConfig } from "../src/lib/workspace/config";
import {
  DEFERRED_KEEP_PREFIX,
  markWorktreeKept,
  releaseSavedDeferredKeep,
  worktreeKeepReason,
} from "../src/lib/utils/worktree-keep";

const BRANCH = "feature/proj-1";
const META: RunMeta = { origin: "task", tracker: "jira", taskKey: "PROJ-1" };
const ID = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000";
const DONE =
  "Implemented the requested feature in src/feature.ts, added unit tests for it, and ran the full test suite. All tests pass and the change is ready for review.";

const ENV_KEYS = [
  "WEBHOOK_QUEUE_DB",
  "DEVINTERN_WORKER_CHILD",
  "AGENT_SANDBOX",
  "AGENT_MODEL",
  "AGENT_EFFORT",
  RUN_ORIGIN_ENV,
] as const;

let dir: string;
let repo: string;
let savedEnv: Record<string, string | undefined>;
let savedOptions: ProgramOptions;
let spies: { mockRestore(): void }[];

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

/** A stand-in agent CLI: logs its argv, then runs `script`. */
function stubAgent(script: string): string {
  const path = join(dir, "agent.sh");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n@@call@@\\n' "$*" >> '${dir}/calls'\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

function calls(): string[] {
  const path = join(dir, "calls");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n@@call@@\n").filter(Boolean);
}

function implement(
  harness: AgentHarness,
  executablePath: string,
  resume: SessionResumeRequest | undefined,
) {
  const taskFile = join(dir, "task.md");
  writeFileSync(taskFile, "PICKUP PROMPT: implement PROJ-1");
  const input = { taskFile, harness, executablePath, enableGit: false, skipComments: true };
  return runResumableSession({
    harness,
    resume,
    startedAt: Date.now(),
    run: (tracker, prompt) => runAgentSession(input, prompt, "implementation", tracker),
  });
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  savedOptions = runContext.options;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "session-resume-run-")));
  repo = join(dir, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "base\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", BRANCH);

  for (const key of ENV_KEYS) delete process.env[key];
  process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
  runContext.options = { git: true, autoCommit: true } as ProgramOptions;
  resetRunRecorder();
  spies = [
    spyOn(process, "cwd").mockReturnValue(repo),
    spyOn(process.stdout, "write").mockImplementation(() => true),
    spyOn(process.stderr, "write").mockImplementation(() => true),
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  resetRunRecorder();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  runContext.options = savedOptions;
  rmSync(dir, { recursive: true, force: true });
});

const claude = getHarness("claude-code")!;
const codex = getHarness("codex")!;
const request: SessionResumeRequest = { id: ID, prompt: "CONTINUATION PROMPT" };

describe("runResumableSession", () => {
  test("a fresh Claude Code session runs under a preset id", async () => {
    const { result, session } = await implement(claude, stubAgent(`echo '${DONE}'`), undefined);

    expect(result.kind).toBe("complete");
    expect(session).toEqual({ id: expect.any(String), harness: "claude-code", cwd: repo });
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toContain(`--session-id ${session!.id}`);
  });

  test("a Codex session id is read from the startup header", async () => {
    const agent = stubAgent(`echo 'session id: ${ID}' >&2\necho '${DONE}'`);
    const { session } = await implement(codex, agent, undefined);

    expect(session).toEqual({ id: ID, harness: "codex", cwd: repo });
  });

  test("resumes the recorded session with the continuation prompt", async () => {
    const { result, session } = await implement(claude, stubAgent(`echo '${DONE}'`), request);

    expect(result.kind).toBe("complete");
    expect(session?.id).toBe(ID);
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toContain(`--resume ${ID}`);
    expect(calls()[0]).toContain("CONTINUATION PROMPT");
    expect(calls()[0]).not.toContain("PICKUP PROMPT");
  });

  test.each([
    ["claude-code", claude, `No conversation found with session ID: ${ID}`],
    ["codex", codex, `Error: thread/resume failed: no rollout found for thread id ${ID}`],
  ])(
    "%s: a missing session falls back to a fresh one with the pickup prompt",
    async (_, harness, message) => {
      const agent = stubAgent(
        `case "$*" in *${ID}*) echo '${message}' >&2; exit 1;; esac\necho '${DONE}'`,
      );
      beginRun(META);
      const { result } = await implement(harness, agent, request);

      expect(result.kind).toBe("complete");
      expect(calls()).toHaveLength(2);
      expect(calls()[1]).toContain("PICKUP PROMPT");
      expect(calls()[1]).not.toContain(ID);
      // Not a task failure: nothing was recorded against the run.
      const store = new RunStore();
      expect(store.listStages(getActiveRunContext()!.id)).toEqual([]);
      store.close();
    },
  );

  test("any other failure of a resumed session is not retried fresh", async () => {
    const agent = stubAgent(
      "sleep 0.1\necho 'some work happened'\necho 'fatal: something else' >&2\nexit 3",
    );
    const error = await implement(claude, agent, request).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(calls()).toHaveLength(1);
  });

  test("a harness without the capability ignores the request", async () => {
    const plain: AgentHarness = {
      name: "plain",
      displayName: "Plain",
      defaultPath: "plain",
      buildArgs: () => [],
    };
    const { result, session } = await implement(plain, stubAgent(`echo '${DONE}'`), request);

    expect(result.kind).toBe("complete");
    expect(session).toBeUndefined();
    expect(calls()).toEqual([expect.stringContaining("PICKUP PROMPT")]);
    expect(calls()[0]).not.toContain(ID);
  });
});

/** A run on {@link BRANCH} whose implementation hits a usage limit; returns its id. */
async function runUntilLimit(): Promise<number> {
  beginRun(META);
  const id = getActiveRunContext()!.id;
  recordRunBranch(BRANCH);
  const agent = stubAgent("echo 'Claude usage limit reached'\nexit 1");
  const error = await implement(claude, agent, undefined).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(UsageLimitError);
  endRun("deferred", "usage limit");
  resetRunRecorder();
  return id;
}

async function pickup(): Promise<SessionPickupDecision> {
  const store = new RunStore();
  try {
    return await resolveSessionPickup({
      runStore: store,
      taskKey: "PROJ-1",
      scope: { tracker: "jira" },
    });
  } finally {
    store.close();
  }
}

describe("retry after a usage limit", () => {
  const resolve = async (overrides: Partial<Parameters<typeof resolveSessionResume>[0]> = {}) =>
    resolveSessionResume({ pickup: await pickup(), harness: claude, comments: [], ...overrides });

  test("records the session on a deferred implementation stage", async () => {
    const id = await runUntilLimit();

    const store = new RunStore();
    const stages = store.listStages(id).filter((stage) => stage.stage === "implementation");
    store.close();
    expect(stages).toHaveLength(1);
    expect(stages[0]!.status).toBe("deferred");
    const sessionId = /--session-id (\S+)/.exec(calls()[0]!)![1];
    expect(JSON.parse(stages[0]!.detail!).session).toEqual({
      id: sessionId,
      harness: "claude-code",
      cwd: repo,
    });
    expect(deferredSession(join(dir, "queue.db"), "PROJ-1", "claude-code")?.cwd).toBe(repo);
  });

  test.each([
    ["a worker child", "1", ["interrupted by a provider network block with Claude Code"]],
    ["an interactive run, which fails instead of deferring", undefined, []],
  ])("a provider network block in %s", async (_name, workerChild, summaries) => {
    if (workerChild) process.env.DEVINTERN_WORKER_CHILD = workerChild;
    beginRun(META);
    const id = getActiveRunContext()!.id;
    recordRunBranch(BRANCH);
    const agent = stubAgent(
      `echo "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · retry"\nexit 1`,
    );
    const error = await implement(claude, agent, undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderBlockedError);
    endRun("deferred", "blocked");
    resetRunRecorder();

    const store = new RunStore();
    const stages = store.listStages(id).filter((stage) => stage.stage === "implementation");
    store.close();
    expect(stages.map((stage) => stage.summary)).toEqual(summaries);
    if (workerChild) {
      expect((await resolve())?.id).toBe(/--session-id (\S+)/.exec(calls()[0]!)![1]);
    }
  });

  test("the same harness gets the session and a prompt with the git state", async () => {
    await runUntilLimit();
    writeFileSync(join(repo, "half-done.ts"), "export {};\n");

    const resume = await resolve();

    expect(resume?.id).toBe(/--session-id (\S+)/.exec(calls()[0]!)![1]);
    expect(resume?.prompt).toContain("You were interrupted while working on this task");
    expect(resume?.prompt).toContain(`Branch: ${BRANCH}`);
    expect(resume?.prompt).toContain("half-done.ts");
  });

  test("the operator's replies are added to the continuation prompt", async () => {
    await runUntilLimit();
    const resume = await resolve({ operatorReply: "## Replies from the Operator\n\n> ship it" });
    expect(resume?.prompt).toContain("Current git state:");
    expect(resume?.prompt.endsWith("> ship it")).toBe(true);
  });

  test("a later deferral that never reached implementation keeps the session", async () => {
    await runUntilLimit();
    beginRun(META);
    recordRunBranch(BRANCH);
    endRun("deferred", "agent_start: not installed");
    resetRunRecorder();

    expect(await resolve()).toBeDefined();
    expect(deferredSession(join(dir, "queue.db"), "PROJ-1", "claude-code")?.cwd).toBe(repo);
  });

  test("a failover that hits its own limit keeps each harness's session", async () => {
    await runUntilLimit();
    const claudeId = /--session-id (\S+)/.exec(calls()[0]!)![1];
    beginRun(META);
    recordRunBranch(BRANCH);
    // Codex runs in another directory, so the directory lookup has to choose too.
    const other = join(dir, "other");
    execFileSync("git", ["clone", "-q", "-b", BRANCH, repo, other]);
    const cwd = process.cwd as unknown as { mockReturnValue(value: string): void };
    cwd.mockReturnValue(other);
    const agent = stubAgent(
      `echo 'session id: ${ID}' >&2\necho "You've hit your usage limit." >&2\nexit 1`,
    );
    const error = await implement(codex, agent, undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UsageLimitError);
    endRun("deferred", "usage limit");
    resetRunRecorder();

    const db = join(dir, "queue.db");
    expect(deferredSession(db, "PROJ-1", "claude-code")?.cwd).toBe(repo);
    expect(deferredSession(db, "PROJ-1", "codex")?.cwd).toBe(other);
    expect(deferredSession(db, "PROJ-1", "opencode")?.cwd).toBe(other);

    const onCodex = await resolve({ harness: codex });
    expect(onCodex?.id).toBe(ID);
    expect(onCodex?.prompt).not.toContain("another agent");

    cwd.mockReturnValue(repo);
    const onClaude = await resolve();
    expect(onClaude?.id).toBe(claudeId);
    expect(onClaude?.prompt).toContain("another agent (codex)");
  });

  test("no resume on a different harness", async () => {
    await runUntilLimit();
    expect(await resolve({ harness: codex })).toBeUndefined();
  });

  test("no resume from another directory", async () => {
    await runUntilLimit();
    const other = join(dir, "other");
    execFileSync("git", ["clone", "-q", "-b", BRANCH, repo, other]);
    (process.cwd as unknown as { mockReturnValue(value: string): void }).mockReturnValue(other);
    expect(await resolve()).toBeUndefined();
  });

  test("no resume when another branch is checked out", async () => {
    await runUntilLimit();
    git("checkout", "-q", "main");
    expect(await resolve()).toBeUndefined();
  });

  test("no resume when a comment arrived while the run waited", async () => {
    await runUntilLimit();
    const created = new Date(Date.now() + 60_000).toISOString();
    const comments = [{ created, updated: created }] as unknown as Parameters<
      typeof resolveSessionResume
    >[0]["comments"];
    expect(await resolve({ comments })).toBeUndefined();
  });

  test("no resume when the task's latest run is not deferred", async () => {
    await runUntilLimit();
    beginRun(META);
    recordRunBranch(BRANCH);
    endRun("failed", "tests failed");
    resetRunRecorder();

    expect(await resolve()).toBeUndefined();
    expect(deferredSession(join(dir, "queue.db"), "PROJ-1", "claude-code")?.cwd).toBeUndefined();
  });
});

describe("RepoManager.createTaskWorktree with reusePath", () => {
  let manager: RepoManager;
  let config: RepoConfig;

  beforeEach(async () => {
    git("checkout", "-q", "main");
    manager = new RepoManager(join(dir, "workspace"));
    config = { name: "backend", remote: `file://${repo}`, defaultBranch: "main", env: {} };
    mkdirSync(join(dir, "workspace"));
    await manager.ensureBareClone(config);
  });

  const inWorktree = (path: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: path, encoding: "utf8" });

  test("recreates a clean worktree at the same path", async () => {
    const first = await manager.createTaskWorktree(config, "PROJ-1");
    inWorktree(first, "switch", "-q", "-c", "feature/work");

    expect(await manager.createTaskWorktree(config, "PROJ-1", { reusePath: first })).toBe(first);
  });

  test("takes the path again after the worktree was removed", async () => {
    const first = await manager.createTaskWorktree(config, "PROJ-1");
    await manager.removeTaskWorktree(config.name, first);

    expect(await manager.createTaskWorktree(config, "PROJ-1", { reusePath: first })).toBe(first);
  });

  test("leaves a worktree with uncommitted work alone", async () => {
    const first = await manager.createTaskWorktree(config, "PROJ-1");
    inWorktree(first, "switch", "-q", "-c", "feature/work");
    writeFileSync(join(first, "unsaved.ts"), "export {};\n");

    expect(await manager.createTaskWorktree(config, "PROJ-1", { reusePath: first })).not.toBe(
      first,
    );
    expect(existsSync(join(first, "unsaved.ts"))).toBe(true);
  });

  test("leaves a worktree marked as kept alone", async () => {
    const first = await manager.createTaskWorktree(config, "PROJ-1");
    inWorktree(first, "switch", "-q", "-c", "feature/work");
    await markWorktreeKept(first, "unsaved work");

    expect(await manager.createTaskWorktree(config, "PROJ-1", { reusePath: first })).not.toBe(
      first,
    );
    expect(existsSync(first)).toBe(true);
  });

  test("leaves a worktree on a detached HEAD alone", async () => {
    const first = await manager.createTaskWorktree(config, "PROJ-1");

    expect(await manager.createTaskWorktree(config, "PROJ-1", { reusePath: first })).not.toBe(
      first,
    );
    expect(existsSync(first)).toBe(true);
  });

  test("uses a new path when the recorded parent directory is gone", async () => {
    const first = await manager.createTaskWorktree(config, "PROJ-1");
    const stale = join(dir, "gone", basename(first));

    const created = await manager.createTaskWorktree(config, "PROJ-1", { reusePath: stale });
    expect(created).not.toBe(stale);
    expect(existsSync(created)).toBe(true);
    expect(existsSync(join(dir, "gone"))).toBe(false);
  });

  test("ignores a path that is not one of the task's worktrees", async () => {
    const other = await manager.createTaskWorktree(config, "PROJ-2");
    inWorktree(other, "switch", "-q", "-c", "feature/other");
    writeFileSync(join(other, "unsaved.ts"), "other task\n");
    await markWorktreeKept(other, `${DEFERRED_KEEP_PREFIX}could not commit`);

    expect(await manager.createTaskWorktree(config, "PROJ-1", { reusePath: other })).not.toBe(
      other,
    );
    expect(await manager.createTaskWorktree(config, "PROJ-1", { reusePath: repo })).not.toBe(repo);
    expect(
      await manager.createTaskWorktree(config, "PROJ-1", {
        reusePath: other,
        takeOverBranch: "feature/other",
      }),
    ).not.toBe(other);
    expect(readFileSync(join(other, "unsaved.ts"), "utf8")).toBe("other task\n");
    expect(await worktreeKeepReason(other)).toContain(DEFERRED_KEEP_PREFIX);
  });

  const DEFERRED_REASON = `${DEFERRED_KEEP_PREFIX}could not commit: hook rejected it`;

  test("takes over a deferred run's worktree on its branch with its uncommitted work", async () => {
    const first = await manager.createTaskWorktree(config, "PROJ-1");
    inWorktree(first, "switch", "-q", "-c", "feature/work");
    writeFileSync(join(first, "unsaved.ts"), "export const halfDone = true;\n");
    await markWorktreeKept(first, DEFERRED_REASON);

    const created = await manager.createTaskWorktree(config, "PROJ-1", {
      reusePath: first,
      takeOverBranch: "feature/work",
    });

    expect(created).toBe(first);
    expect(readFileSync(join(first, "unsaved.ts"), "utf8")).toBe("export const halfDone = true;\n");
    expect(inWorktree(first, "branch", "--show-current").trim()).toBe("feature/work");
    expect(await worktreeKeepReason(first)).toBe(DEFERRED_REASON);
  });

  async function excludedWorktree(input: {
    reason?: string;
    branch?: string;
    dirty?: boolean;
    lock?: boolean;
  }): Promise<{ path: string; release?: () => void }> {
    const path = await manager.createTaskWorktree(config, "PROJ-1");
    if (input.branch) inWorktree(path, "switch", "-q", "-c", input.branch);
    if (input.dirty ?? true) writeFileSync(join(path, "unsaved.ts"), "keep me\n");
    if (input.reason) await markWorktreeKept(path, input.reason);
    let release: (() => void) | undefined;
    if (input.lock) {
      const lock = new LockManager(
        checkoutLocksDir(join(dir, "workspace")),
        checkoutLockFileName(path),
      );
      expect(lock.acquire().success).toBe(true);
      release = () => lock.release();
    }
    return { path, ...(release ? { release } : {}) };
  }

  test("does not take over a worktree kept for another reason", async () => {
    const setup = await excludedWorktree({
      branch: "feature/work",
      reason: "secret-like files not committed: .env",
    });
    const created = await manager.createTaskWorktree(config, "PROJ-1", {
      reusePath: setup.path,
      takeOverBranch: "feature/work",
    });

    expect(created).not.toBe(setup.path);
    expect(readFileSync(join(setup.path, "unsaved.ts"), "utf8")).toBe("keep me\n");
    expect(inWorktree(setup.path, "branch", "--show-current").trim()).toBe("feature/work");
    expect(await worktreeKeepReason(setup.path)).toBe("secret-like files not committed: .env");
  });

  test("does not take over a dirty worktree without a deferred marker", async () => {
    const setup = await excludedWorktree({ branch: "feature/work" });
    const created = await manager.createTaskWorktree(config, "PROJ-1", {
      reusePath: setup.path,
      takeOverBranch: "feature/work",
    });

    expect(created).not.toBe(setup.path);
    expect(readFileSync(join(setup.path, "unsaved.ts"), "utf8")).toBe("keep me\n");
    expect(inWorktree(setup.path, "branch", "--show-current").trim()).toBe("feature/work");
    expect(await worktreeKeepReason(setup.path)).toBeUndefined();
  });

  test("does not take over a deferred worktree on another branch", async () => {
    const setup = await excludedWorktree({
      branch: "feature/other",
      reason: DEFERRED_REASON,
    });
    const created = await manager.createTaskWorktree(config, "PROJ-1", {
      reusePath: setup.path,
      takeOverBranch: "feature/work",
    });

    expect(created).not.toBe(setup.path);
    expect(readFileSync(join(setup.path, "unsaved.ts"), "utf8")).toBe("keep me\n");
    expect(inWorktree(setup.path, "branch", "--show-current").trim()).toBe("feature/other");
    expect(await worktreeKeepReason(setup.path)).toBe(DEFERRED_REASON);
  });

  test("does not take over a detached deferred worktree", async () => {
    const setup = await excludedWorktree({ reason: DEFERRED_REASON });
    const created = await manager.createTaskWorktree(config, "PROJ-1", {
      reusePath: setup.path,
      takeOverBranch: "feature/work",
    });

    expect(created).not.toBe(setup.path);
    expect(readFileSync(join(setup.path, "unsaved.ts"), "utf8")).toBe("keep me\n");
    expect(inWorktree(setup.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("HEAD");
    expect(await worktreeKeepReason(setup.path)).toBe(DEFERRED_REASON);
  });

  test("keeps a deferred marker while work is uncommitted and drops it after the commit", async () => {
    const first = await manager.createTaskWorktree(config, "PROJ-1");
    inWorktree(first, "switch", "-q", "-c", "feature/work");
    writeFileSync(join(first, "unsaved.ts"), "work\n");
    await markWorktreeKept(first, DEFERRED_REASON);

    await releaseSavedDeferredKeep(first);
    expect(await worktreeKeepReason(first)).toBe(DEFERRED_REASON);

    inWorktree(first, "add", "unsaved.ts");
    inWorktree(
      first,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "work",
    );
    await releaseSavedDeferredKeep(first);
    expect(await worktreeKeepReason(first)).toBeUndefined();
  });

  test("does not take over a deferred worktree a live run is using", async () => {
    const setup = await excludedWorktree({
      branch: "feature/work",
      reason: DEFERRED_REASON,
      lock: true,
    });
    try {
      const created = await manager.createTaskWorktree(config, "PROJ-1", {
        reusePath: setup.path,
        takeOverBranch: "feature/work",
      });

      expect(created).not.toBe(setup.path);
      expect(readFileSync(join(setup.path, "unsaved.ts"), "utf8")).toBe("keep me\n");
      expect(inWorktree(setup.path, "branch", "--show-current").trim()).toBe("feature/work");
      expect(await worktreeKeepReason(setup.path)).toBe(DEFERRED_REASON);
    } finally {
      setup.release?.();
    }
  });

  test("does not reuse a clean deferred worktree a live run is using either", async () => {
    const setup = await excludedWorktree({
      branch: "feature/work",
      reason: DEFERRED_REASON,
      dirty: false,
      lock: true,
    });
    try {
      const created = await manager.createTaskWorktree(config, "PROJ-1", {
        reusePath: setup.path,
        takeOverBranch: "feature/work",
      });

      expect(created).not.toBe(setup.path);
      expect(existsSync(setup.path)).toBe(true);
      expect(inWorktree(setup.path, "branch", "--show-current").trim()).toBe("feature/work");
      expect(await worktreeKeepReason(setup.path)).toBe(DEFERRED_REASON);
    } finally {
      setup.release?.();
    }
  });
});

describe("retry in a deferred run's worktree after a hook rejected the WIP commit", () => {
  let manager: RepoManager;
  let config: RepoConfig;
  let worktree: string;

  const inWorktree = (path: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: path, encoding: "utf8" });

  const setCwd = (path: string) => {
    (process.cwd as unknown as { mockReturnValue(value: string): void }).mockReturnValue(path);
  };

  beforeEach(async () => {
    git("checkout", "-q", "main");
    mkdirSync(join(dir, "workspace"));
    manager = new RepoManager(join(dir, "workspace"));
    config = { name: "backend", remote: `file://${repo}`, defaultBranch: "main", env: {} };
    await manager.ensureBareClone(config);
    worktree = await manager.createTaskWorktree(config, "PROJ-1");
    inWorktree(worktree, "checkout", "-q", BRANCH);
    const hooks = resolve(
      worktree,
      inWorktree(worktree, "rev-parse", "--git-path", "hooks").trim(),
    );
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho 'typecheck failed' >&2\nexit 1\n");
    chmodSync(join(hooks, "pre-commit"), 0o755);
  });

  test("the same harness takes the path over, keeps the work and marker, and resumes the session", async () => {
    setCwd(worktree);
    process.env[RUN_ORIGIN_ENV] = "worker";
    writeFileSync(join(worktree, "README.md"), "edited\n");
    writeFileSync(join(worktree, "feature.ts"), "half done\n");
    beginRun(META);
    const id = getActiveRunContext()!.id;
    recordRunBranch(BRANCH);
    const limited = stubAgent("echo 'Claude usage limit reached'\nexit 1");
    const error = await implement(claude, limited, undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UsageLimitError);
    const sessionId = /--session-id (\S+)/.exec(calls()[0]!)![1];
    await finishDeferredRun("usage limit");
    resetRunRecorder();

    const stored = new RunStore();
    expect(stored.getRun(id)).toMatchObject({ status: "deferred", workStatus: "kept" });
    stored.close();
    expect(readFileSync(join(worktree, "feature.ts"), "utf8")).toBe("half done\n");
    const marker = await worktreeKeepReason(worktree);
    expect(marker).toStartWith(DEFERRED_KEEP_PREFIX);

    const session = deferredSession(join(dir, "queue.db"), "PROJ-1", "claude-code");
    expect(session).toMatchObject({ cwd: worktree, branch: BRANCH });
    const retryPath = await manager.createTaskWorktree(config, "PROJ-1", {
      reusePath: session!.cwd,
      takeOverBranch: session!.branch!,
    });
    expect(retryPath).toBe(worktree);
    expect(readFileSync(join(worktree, "README.md"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(worktree, "feature.ts"), "utf8")).toBe("half done\n");
    expect(await worktreeKeepReason(worktree)).toBe(marker);

    const originalContinue = Utils.continueFeatureBranch;
    Utils.continueFeatureBranch = (branch, options) =>
      originalContinue(branch, { ...options, cwd: worktree });
    try {
      expect(
        await ensureFeatureBranch({
          taskKey: "PROJ-1",
          workflowKey: "PROJ-1",
          effectiveTargetBranch: "main",
          resumeBranch: BRANCH,
        }),
      ).toBe(true);
    } finally {
      Utils.continueFeatureBranch = originalContinue;
    }
    expect(readFileSync(join(worktree, "feature.ts"), "utf8")).toBe("half done\n");
    expect(await worktreeKeepReason(worktree)).toBe(marker);

    const store = new RunStore();
    let pickup: SessionPickupDecision;
    try {
      pickup = await resolveSessionPickup({
        runStore: store,
        taskKey: "PROJ-1",
        scope: { tracker: "jira" },
      });
    } finally {
      store.close();
    }
    expect(pickup.kind).toBe("resume");
    const resume = await resolveSessionResume({ pickup, harness: claude, comments: [] });
    expect(resume?.id).toBe(sessionId);
    expect(resume?.prompt).toContain(`Branch: ${BRANCH}`);

    const retryAgent = stubAgent(`echo '${DONE}'`);
    await implement(claude, retryAgent, resume);
    expect(calls()[1]).toContain(`--resume ${sessionId}`);
  });

  test("a fresh-branch decision moves the deferred work aside instead of discarding it", async () => {
    setCwd(worktree);
    writeFileSync(join(worktree, "README.md"), "edited\n");
    writeFileSync(join(worktree, "feature.ts"), "untracked work\n");
    await markWorktreeKept(worktree, `${DEFERRED_KEEP_PREFIX}auto-commit is disabled`);
    // The process cwd is mocked to the worktree; chdir would only confirm it.
    const chdir = spyOn(process, "chdir").mockImplementation(() => {});
    try {
      expect(
        await ensureFeatureBranch({
          taskKey: "PROJ-1",
          workflowKey: "PROJ-1",
          effectiveTargetBranch: "main",
          resumeBranch: undefined,
        }),
      ).toBe(false);
    } finally {
      chdir.mockRestore();
    }

    const worktrees = manager.repoWorktreesDir("backend");
    const asideName = readdirSync(worktrees).find((entry) =>
      entry.startsWith(`${basename(worktree)}-kept-`),
    );
    expect(asideName).toBeDefined();
    const aside = join(worktrees, asideName!);
    expect(readFileSync(join(aside, "README.md"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(aside, "feature.ts"), "utf8")).toBe("untracked work\n");
    const asideReason = await worktreeKeepReason(aside);
    expect(asideReason).toContain("not resumed");
    expect(asideReason?.startsWith(DEFERRED_KEEP_PREFIX)).toBe(false);
    expect(inWorktree(aside, "branch", "--show-current").trim()).toBe(BRANCH);

    // The retry got a clean new worktree at the same path and a fresh branch.
    expect(existsSync(join(worktree, "feature.ts"))).toBe(false);
    expect(inWorktree(worktree, "branch", "--show-current").trim()).toBe(`${BRANCH}-attempt-2`);
  });
});
