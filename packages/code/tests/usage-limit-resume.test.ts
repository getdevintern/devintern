/**
 * A usage limit mid-run keeps the run's work: it is committed to the task
 * branch, and the retry resumes that branch instead of cutting `-attempt-2`.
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarnessUnavailableError, UsageLimitError } from "@devintern/agent-harness";
import { AGENT_START_MAX_ATTEMPTS_ENV } from "../src/lib/agent/agent-start-failure";
import { runContext } from "../src/lib/cli/context";
import type { ProgramOptions } from "../src/lib/cli/program";
import { RUN_ORIGIN_ENV } from "../src/lib/observability/analytics";
import {
  RunStore,
  beginRun,
  endRun,
  getActiveRunContext,
  recordRunBranch,
  recordRunTicket,
  resetRunRecorder,
} from "../src/lib/state/run-recorder";
import type { RunMeta } from "../src/lib/state/run-types";
import { pickupSelection, resolveSessionPickup } from "../src/lib/state/session-pickup";
import type { SessionPickupDecision } from "../src/lib/state/session-pickup";
import { resolveDeliveryResume } from "../src/lib/task/deferred-resume";
import { ensureFeatureBranch, taskSteps } from "../src/lib/task/pipeline";
import { handleTaskFailure } from "../src/lib/task/task-failure";
import { preserveDeferredWork } from "../src/lib/task/preserve-deferred-work";
import { Utils } from "../src/lib/utils";
import { markWorktreeKept, worktreeKeepReason } from "../src/lib/utils/worktree-keep";
import {
  HARNESS_UNAVAILABLE_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
  WORKER_CHILD_ENV,
} from "../src/lib/worker/usage-limit-protocol";
import { WORKSPACE_REPO_ENV } from "../src/lib/workspace/env";
import { RepoManager } from "../src/lib/workspace/repo-manager";
import type { RepoConfig } from "../src/lib/workspace/config";
import type { Comment } from "../src/types/task-tracker";
import { DeliveryBriefing } from "../src/lib/agent/delivery-summary";
import {
  readDeliveryCheckpoint,
  restoreDeliveryCheckpoint,
  withDeliveryCheckpoint,
} from "../src/lib/task/delivery-checkpoint";
import { skipCompletedSteps } from "../src/lib/task/skip-completed-steps";
import { runTaskSteps } from "../src/lib/task/step-runner";
import type { TaskStep } from "../src/lib/task/step-runner";

const BRANCH = "feature/proj-1";
const META: RunMeta = { origin: "task", tracker: "jira", taskKey: "PROJ-1" };

const ENV_KEYS = [
  WORKER_CHILD_ENV,
  "WEBHOOK_QUEUE_DB",
  RUN_ORIGIN_ENV,
  AGENT_START_MAX_ATTEMPTS_ENV,
  WORKSPACE_REPO_ENV,
  "DEVINTERN_WORKSPACE_DIR",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

let dir: string;
let repo: string;
let savedEnv: Record<string, string | undefined>;
let savedOptions: ProgramOptions;
let spies: { mockRestore(): void }[];

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  savedOptions = runContext.options;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "usage-limit-resume-")));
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
  process.env[WORKER_CHILD_ENV] = "1";
  process.env[RUN_ORIGIN_ENV] = "worker";
  process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
  process.env.DEVINTERN_WORKSPACE_DIR = dir;
  runContext.options = { git: true, autoCommit: true } as ProgramOptions;
  runContext.activeTaskContext = null;
  resetRunRecorder();
  // Every git call under test takes its directory from `process.cwd()`.
  spies = [
    spyOn(process, "cwd").mockReturnValue(repo),
    spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as typeof process.exit),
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
  runContext.activeTaskContext = null;
  rmSync(dir, { recursive: true, force: true });
});

/** A run on {@link BRANCH} that hits a usage limit; returns its id. */
async function runUntilLimit(): Promise<number> {
  beginRun(META);
  const id = getActiveRunContext()!.id;
  recordRunBranch(BRANCH);
  const thrown = await handleTaskFailure(new UsageLimitError("in 2h"), {
    taskKey: "PROJ-1",
    taskIndex: 0,
    totalTasks: 1,
  }).catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(ExitCalled);
  expect((thrown as ExitCalled).code).toBe(USAGE_LIMIT_EXIT_CODE);
  return id;
}

async function resolvePickup(): Promise<SessionPickupDecision> {
  const store = new RunStore();
  try {
    return await resolveSessionPickup({
      runStore: store,
      taskKey: "PROJ-1",
      scope: { tracker: "jira" },
      branchExists: (branch) => Utils.gitRefExists(`refs/heads/${branch}`, { cwd: repo }),
      hasLandedCommits: ({ branch }) =>
        Utils.hasCommitsAhead(branch, "main", { cwd: repo, basePreference: "local-first" }),
    });
  } finally {
    store.close();
  }
}

function getRun(id: number) {
  const store = new RunStore();
  try {
    return store.getRun(id)!;
  } finally {
    store.close();
  }
}

describe("usage limit during implementation", () => {
  test("commits the work locally, defers the run, and the retry resumes the branch", async () => {
    writeFileSync(join(repo, "feature.ts"), "export const done = true;\n");
    const id = await runUntilLimit();

    expect(git("log", "-1", "--format=%s")).toBe(
      `wip(PROJ-1): preserve unfinished work from run #${id}`,
    );
    expect(git("status", "--porcelain", "--untracked-files=no")).toBe("");
    const run = getRun(id);
    expect(run.status).toBe("deferred");
    expect(run.workStatus).toBe("saved");
    expect(run.workRef).toBe(BRANCH);
    expect(run.outcomeReason).toContain(`work committed locally on branch '${BRANCH}'`);

    const decision = await resolvePickup();
    expect(decision).toMatchObject({
      kind: "resume",
      session: { runId: id, status: "deferred", branch: BRANCH },
    });
    expect(decision.kind === "resume" && decision.session.deferred?.implementation).toBeFalsy();
  });

  test("never pushes the WIP commit", async () => {
    const remote = join(dir, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    git("remote", "add", "origin", remote);
    writeFileSync(join(repo, "feature.ts"), "work\n");
    await runUntilLimit();

    expect(execFileSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf8" })).toBe("");
  });

  test("a clean branch with no commits yet is still resumed, not replaced", async () => {
    const id = await runUntilLimit();

    expect(getRun(id).workStatus).toBe("none");
    expect(await resolvePickup()).toMatchObject({ kind: "resume", session: { branch: BRANCH } });
  });

  test("foreground runs commit the work too", async () => {
    delete process.env[WORKER_CHILD_ENV];
    delete process.env[RUN_ORIGIN_ENV];
    writeFileSync(join(repo, "feature.ts"), "work\n");
    beginRun(META);
    recordRunBranch(BRANCH);
    await handleTaskFailure(new UsageLimitError("in 2h"), {
      taskKey: "PROJ-1",
      taskIndex: 0,
      totalTasks: 2,
    }).catch(() => {});

    expect(git("log", "-1", "--format=%s")).toStartWith("wip(PROJ-1)");
  });

  test("work on a branch the run did not record is left alone", async () => {
    git("checkout", "-q", "-b", "someone-elses");
    writeFileSync(join(repo, "feature.ts"), "work\n");
    await runUntilLimit();

    expect(git("log", "-1", "--format=%s")).toBe("base");
    expect(existsSync(join(repo, "feature.ts"))).toBe(true);
  });
});

describe("work that cannot be committed", () => {
  test("a rejecting hook leaves it uncommitted in a kept worktree", async () => {
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho 'typecheck failed' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    git("config", "core.hooksPath", join(repo, ".git", "hooks"));
    writeFileSync(join(repo, "feature.ts"), "half done\n");
    const id = await runUntilLimit();

    expect(getRun(id).workStatus).toBe("kept");
    expect(readFileSync(join(repo, "feature.ts"), "utf8")).toBe("half done\n");
    expect(await worktreeKeepReason(repo)).toContain("could not commit");
    // No commits, but the retry must still take this branch.
    expect(await resolvePickup()).toMatchObject({ kind: "resume", session: { branch: BRANCH } });
  });

  test("--no-auto-commit keeps the worktree instead of committing", async () => {
    runContext.options = { git: true, autoCommit: false } as ProgramOptions;
    writeFileSync(join(repo, "feature.ts"), "work\n");
    await runUntilLimit();

    expect(git("log", "-1", "--format=%s")).toBe("base");
    expect(await worktreeKeepReason(repo)).toContain("auto-commit is disabled");
  });

  test("secret-looking files stay uncommitted and keep the worktree", async () => {
    writeFileSync(join(repo, "feature.ts"), "work\n");
    writeFileSync(join(repo, ".env"), "TOKEN=x\n");
    await runUntilLimit();

    expect(git("show", "--name-only", "--format=", "HEAD")).toBe("feature.ts");
    expect(await worktreeKeepReason(repo)).toContain("secret-like files not committed: .env");
  });
});

describe("secret-looking files across a deferral", () => {
  /** A second worktree retries the task; returns what its delivery commit holds. */
  async function retryElsewhere(): Promise<{ resumed: boolean; committed: string[] }> {
    const decision = await resolvePickup();
    const owned = join(dir, "owned");
    const retry = join(owned, "retry");
    mkdirSync(owned, { recursive: true });
    git("worktree", "add", "-q", "--detach", retry, "main");
    const inRetry = (...args: string[]) =>
      execFileSync("git", args, { cwd: retry, encoding: "utf8" }).trim();
    if (decision.kind === "resume") {
      const resumed = await Utils.continueFeatureBranch(decision.session.branch, {
        cwd: retry,
        ownedWorktreeRoot: owned,
      });
      expect(resumed.success).toBe(true);
    } else {
      inRetry("checkout", "-q", "-b", `${BRANCH}-attempt-2`);
    }
    writeFileSync(join(retry, "retry.ts"), "retry work\n");
    const commit = await Utils.commitChanges("PROJ-1", "retry", { cwd: retry });
    expect(commit.success).toBe(true);
    return {
      resumed: decision.kind === "resume",
      committed: inRetry("ls-tree", "-r", "--name-only", "HEAD").split("\n"),
    };
  }

  // The task worktree lives under the owned root, so a resume could free it.
  beforeEach(() => {
    mkdirSync(join(dir, "owned"));
    git("checkout", "-q", "main");
    const holder = join(dir, "owned", "first");
    git("worktree", "add", "-q", holder, BRANCH);
    repo = holder;
    (process.cwd as unknown as { mockReturnValue(value: string): void }).mockReturnValue(holder);
  });

  for (const [name, arrange] of [
    ["withheld from the WIP commit", () => {}],
    [
      "left behind with --no-auto-commit",
      () => {
        runContext.options = { git: true, autoCommit: false } as ProgramOptions;
      },
    ],
  ] as const) {
    test(`a non-ignored .env ${name} never reaches the retry's delivery commit`, async () => {
      arrange();
      writeFileSync(join(repo, "feature.ts"), "work\n");
      writeFileSync(join(repo, ".env"), "TOKEN=supersecret\n");
      const id = await runUntilLimit();
      expect(getRun(id).outcomeReason).toContain("branch is not resumed automatically");

      const retry = await retryElsewhere();
      expect(retry.resumed).toBe(false);
      expect(retry.committed).toContain("retry.ts");
      expect(retry.committed).not.toContain(".env");
      expect(readFileSync(join(repo, ".env"), "utf8")).toBe("TOKEN=supersecret\n");
    });
  }

  test("a retry pinned to an older run on the branch does not resume it either", async () => {
    beginRun(META);
    const older = getActiveRunContext()!.id;
    recordRunBranch(BRANCH);
    endRun("failed", "boom");
    writeFileSync(join(repo, ".env"), "TOKEN=supersecret\n");
    await runUntilLimit();
    // A later run elsewhere, so the pin does not simply give way to the deferral.
    beginRun(META);
    recordRunBranch(`${BRANCH}-attempt-2`);
    endRun("failed", "boom");

    const store = new RunStore();
    try {
      expect(
        await resolveSessionPickup({
          runStore: store,
          taskKey: "PROJ-1",
          scope: { tracker: "jira" },
          runId: older,
        }),
      ).toMatchObject({ kind: "fresh", reason: expect.stringContaining("secret-looking") });
    } finally {
      store.close();
    }
  });
});

describe("worktree reuse on retry", () => {
  const prepare = async () => {
    const original = Utils.continueFeatureBranch;
    Utils.continueFeatureBranch = (branch, options) => original(branch, { ...options, cwd: repo });
    try {
      return await ensureFeatureBranch({
        taskKey: "PROJ-1",
        workflowKey: "PROJ-1",
        effectiveTargetBranch: "main",
        resumeBranch: BRANCH,
      });
    } finally {
      Utils.continueFeatureBranch = original;
    }
  };

  test("resuming in the same worktree keeps a deferred run's uncommitted work", async () => {
    runContext.options = { git: true, autoCommit: false } as ProgramOptions;
    writeFileSync(join(repo, "README.md"), "edited\n");
    writeFileSync(join(repo, "feature.ts"), "untracked\n");
    await runUntilLimit();

    expect(await prepare()).toBe(true);
    expect(git("branch", "--show-current")).toBe(BRANCH);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(repo, "feature.ts"), "utf8")).toBe("untracked\n");
    expect(git("branch", "--list", "feature/*-attempt-*")).toBe("");
    // Still the only copy until the retry commits it, so the marker stays.
    expect(await worktreeKeepReason(repo)).toContain("auto-commit is disabled");
  });

  test("resuming does not clear a marker protecting other work", async () => {
    await markWorktreeKept(repo, "secret-like files not committed: .env");
    expect(await prepare()).toBe(true);
    expect(await worktreeKeepReason(repo)).toContain("secret-like");
  });
});

describe("a retry whose agent CLI cannot start", () => {
  async function runUntilStartFailure(exitCode: number): Promise<number> {
    beginRun(META);
    const id = getActiveRunContext()!.id;
    recordRunBranch(BRANCH);
    const thrown = await handleTaskFailure(new HarnessUnavailableError("codex is not logged in"), {
      taskKey: "PROJ-1",
      taskIndex: 0,
      totalTasks: 1,
    }).catch((error: unknown) => error);
    expect((thrown as ExitCalled).code).toBe(exitCode);
    return id;
  }

  for (const [status, maxAttempts, exitCode] of [
    ["deferred", "5", HARNESS_UNAVAILABLE_EXIT_CODE],
    ["failed", "1", 1],
  ] as const) {
    test(`commits the work it took over (${status})`, async () => {
      process.env[AGENT_START_MAX_ATTEMPTS_ENV] = maxAttempts;
      writeFileSync(join(repo, "feature.ts"), "taken over\n");
      const id = await runUntilStartFailure(exitCode);

      expect(git("show", "HEAD:feature.ts")).toBe("taken over");
      expect(getRun(id)).toMatchObject({ status, workStatus: "saved" });
      expect(getRun(id).outcomeReason).toStartWith("agent_start: ");
      expect(await resolvePickup()).toMatchObject({ kind: "resume", session: { branch: BRANCH } });
    });

    test(`marks the worktree again when the work cannot be committed (${status})`, async () => {
      process.env[AGENT_START_MAX_ATTEMPTS_ENV] = maxAttempts;
      runContext.options = { git: true, autoCommit: false } as ProgramOptions;
      writeFileSync(join(repo, "feature.ts"), "taken over\n");
      const id = await runUntilStartFailure(exitCode);

      expect(getRun(id)).toMatchObject({ status, workStatus: "kept" });
      expect(await worktreeKeepReason(repo)).toContain("auto-commit is disabled");
      expect(readFileSync(join(repo, "feature.ts"), "utf8")).toBe("taken over\n");
    });
  }

  test("secret-looking files left when start attempts run out block a resume", async () => {
    process.env[AGENT_START_MAX_ATTEMPTS_ENV] = "1";
    writeFileSync(join(repo, "feature.ts"), "taken over\n");
    writeFileSync(join(repo, ".env"), "TOKEN=x\n");
    const id = await runUntilStartFailure(1);

    expect(getRun(id).status).toBe("failed");
    expect(git("show", "--name-only", "--format=", "HEAD")).toBe("feature.ts");
    expect(await resolvePickup()).toMatchObject({
      kind: "fresh",
      reason: expect.stringContaining("secret-looking"),
    });
  });
});

describe("how far a deferred attempt got", () => {
  function deferredRun(input: {
    step: string;
    stages?: [stage: "feasibility" | "implementation", status: "succeeded" | "failed"][];
    branch?: string;
  }): number {
    const store = new RunStore();
    try {
      const id = store.createRun({ ...META, branch: input.branch ?? BRANCH });
      store.startStep(id, input.step);
      for (const [stage, status] of input.stages ?? []) {
        store.addStage(id, stage, status, "stage", JSON.stringify({ report: "the report" }));
      }
      store.finishRun(id, "deferred", "usage limit");
      return id;
    } finally {
      store.close();
    }
  }

  const progress = async () => {
    const decision = await resolvePickup();
    return decision.kind === "resume" ? decision.session.deferred : undefined;
  };

  test("a limit during the feasibility check repeats it", async () => {
    deferredRun({ step: "feasibility" });
    expect(await progress()).toEqual({ feasibilityDone: false });
  });

  test("a limit during implementation skips only the feasibility check", async () => {
    deferredRun({ step: "implement", stages: [["feasibility", "succeeded"]] });
    expect(await progress()).toEqual({ feasibilityDone: true });
  });

  test("a limit after implementation names the step to resume at", async () => {
    deferredRun({ step: "verify", stages: [["implementation", "succeeded"]] });
    expect(await progress()).toMatchObject({
      feasibilityDone: true,
      implementation: { step: "verify", report: "the report" },
    });
  });

  test("a later failover that hit its own limit does not hide earlier progress", async () => {
    deferredRun({ step: "verify", stages: [["implementation", "succeeded"]] });
    deferredRun({ step: "prepare-prompt" });
    expect(await progress()).toMatchObject({ implementation: { step: "verify" } });
  });

  test("an incomplete implementation is not resumed at delivery", async () => {
    deferredRun({ step: "commit", stages: [["implementation", "failed"]] });
    expect((await progress())?.implementation).toBeUndefined();
  });

  test("progress on another branch is not inherited", async () => {
    git("branch", "feature/other");
    deferredRun({
      step: "verify",
      stages: [["implementation", "succeeded"]],
      branch: "feature/other",
    });
    deferredRun({ step: "prepare-prompt" });
    expect(await progress()).toEqual({ feasibilityDone: false });
  });

  test("a pinned retry target gives way to a newer deferred run on its branch", async () => {
    const store = new RunStore();
    const failed = store.createRun({ ...META, branch: BRANCH });
    store.finishRun(failed, "failed", "boom");
    const deferred = deferredRun({ step: "verify", stages: [["implementation", "succeeded"]] });
    try {
      const decision = await resolveSessionPickup({
        runStore: store,
        taskKey: "PROJ-1",
        scope: { tracker: "jira" },
        ...pickupSelection(undefined, {
          DEVINTERN_PICKUP_RUN_ID: String(failed),
        } as NodeJS.ProcessEnv),
      });
      expect(decision).toMatchObject({ kind: "resume", session: { runId: deferred } });
    } finally {
      store.close();
    }
  });
});

describe("resuming delivery", () => {
  function pickup(taskDescription?: string): SessionPickupDecision {
    return {
      kind: "resume",
      session: {
        runId: 1,
        taskKey: "PROJ-1",
        status: "deferred",
        branch: BRANCH,
        deferred: {
          feasibilityDone: true,
          implementation: {
            runStartedAt: Date.now(),
            step: "verify",
            report: "recorded report",
            ...(taskDescription ? { taskDescription } : {}),
          },
        },
      },
    };
  }

  function commitWork(): void {
    writeFileSync(join(repo, "feature.ts"), "work\n");
    git("add", "feature.ts");
    git("commit", "-q", "-m", "wip");
  }

  const resolve = (decision: SessionPickupDecision, comments: Comment[] = []) =>
    resolveDeliveryResume({ pickup: decision, taskDir: dir, targetBranch: "main", comments });

  function comment(created: number, updated = created): Comment {
    return {
      id: "1",
      author: "Reporter",
      body: "also handle X",
      created: new Date(created).toISOString(),
      updated: new Date(updated).toISOString(),
    };
  }

  test("implementation runs again when the operator replied since the deferral", async () => {
    writeFileSync(join(repo, "feature.ts"), "work\n");
    const deliver = (repliedAt?: number) =>
      resolveDeliveryResume({
        pickup: pickup(),
        taskDir: dir,
        targetBranch: "main",
        comments: [],
        repliedAt,
      });
    expect(await deliver()).toBeDefined();
    // The deferred attempt had already read a reply sent before it started.
    expect(await deliver(1)).toBeDefined();
    expect(await deliver(Date.now() + 60_000)).toBeUndefined();
  });

  test("implementation runs again when a comment arrived since the deferral", async () => {
    commitWork();
    expect(await resolve(pickup(), [comment(Date.now() + 60_000)])).toBeUndefined();
    expect(await resolve(pickup(), [comment(0, Date.now() + 60_000)])).toBeUndefined();
    expect(await resolve(pickup(), [comment(0)])).toBeDefined();
  });

  test("carries the results of the delivery steps the deferred run completed", async () => {
    commitWork();
    const decision = pickup();
    const results = {
      autoReviewOutcome: { unresolvedFindings: 1, openFindings: "- race in the poller" },
      remainingWork: [["verify", [{ requirement: "enable the webhook" }]]],
    };
    const path = join(dir, "delivery-checkpoint.json");
    writeFileSync(path, JSON.stringify(results));
    const later = new Date(Date.now() + 5_000);
    utimesSync(path, later, later);
    expect((await resolve(decision))?.checkpoint as unknown).toEqual(results);

    utimesSync(path, new Date(0), new Date(0));
    expect((await resolve(decision))?.checkpoint).toBeUndefined();
  });

  test("uses the summary file the deferred run left", async () => {
    commitWork();
    const decision = pickup();
    const path = join(dir, "implementation-summary.md");
    writeFileSync(path, "full summary");
    const later = new Date(Date.now() + 5_000);
    utimesSync(path, later, later);
    expect(await resolve(decision)).toEqual({ step: "verify", summary: "full summary" });
  });

  test("falls back to the recorded report when the file is older or gone", async () => {
    commitWork();
    const path = join(dir, "implementation-summary.md");
    writeFileSync(path, "stale summary");
    utimesSync(path, new Date(0), new Date(0));
    expect(await resolve(pickup())).toEqual({ step: "verify", summary: "recorded report" });
  });

  test("implementation runs again when the run is not on the deferred branch", async () => {
    writeFileSync(join(repo, "feature.ts"), "work\n");
    git("add", "feature.ts");
    git("commit", "-q", "-m", "work");
    git("checkout", "-q", "-b", `${BRANCH}-attempt-2`, "main");
    expect(await resolve(pickup())).toBeUndefined();
  });

  test("implementation runs again when the branch holds no work", async () => {
    expect(await resolve(pickup())).toBeUndefined();
  });

  test("implementation runs again when the task changed since the deferral", async () => {
    commitWork();
    beginRun(META);
    recordRunTicket({ description: "the new ask" });
    expect(await resolve(pickup("the old ask"))).toBeUndefined();
    expect(await resolve(pickup("the new ask"))).toBeDefined();
    endRun("succeeded");
  });

  test("the feasibility step is skipped for a deferred run that was past it", async () => {
    const step = taskSteps.find((candidate) => candidate.name === "feasibility")!;
    // Without the skip this would spawn the clarity agent from an empty context.
    await step.run({ skipClarityCheck: false, pickup: pickup() } as unknown as Parameters<
      typeof step.run
    >[0]);
  });
});

describe("automation base worktree", () => {
  const config = () => ({ name: "app", remote: repo, defaultBranch: "main" }) as RepoConfig;

  async function baseOnTaskBranch(): Promise<{ manager: RepoManager; base: string }> {
    git("checkout", "-q", "main");
    const manager = new RepoManager(dir);
    await manager.ensureBareClone(config());
    const base = await manager.ensureBaseWorktree(config());
    execFileSync("git", ["checkout", "-q", "-b", "feature/auto"], { cwd: base });
    return { manager, base };
  }

  for (const [name, autoCommit] of [
    ["a rejecting hook", true],
    ["--no-auto-commit", false],
  ] as const) {
    test(`the next sync keeps work a deferred run could not commit (${name})`, async () => {
      const { manager, base } = await baseOnTaskBranch();
      const inBase = (...args: string[]) =>
        execFileSync("git", args, { cwd: base, encoding: "utf8" }).trim();
      const hooks = join(dir, "hooks");
      mkdirSync(hooks);
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(hooks, "pre-commit"), 0o755);
      inBase("config", "--worktree", "core.hooksPath", hooks);
      writeFileSync(join(base, "README.md"), "deferred agent work\n");
      writeFileSync(join(base, "feature.ts"), "untracked work\n");

      const preserved = await preserveDeferredWork({
        taskKey: "auto",
        branch: "feature/auto",
        autoCommit,
        disposable: true,
        cwd: base,
      });
      expect(preserved.kind).toBe("kept");

      expect(await manager.ensureBaseWorktree(config())).toBe(base);
      expect(readFileSync(join(base, "README.md"), "utf8")).toBe("base\n");
      expect(await worktreeKeepReason(base)).toBeUndefined();

      // The retry resumes the branch in the fresh base and gets the work back.
      const resumed = await Utils.continueFeatureBranch("feature/auto", {
        cwd: base,
        ownedWorktreeRoot: manager.repoWorktreesDir("app"),
      });
      expect(resumed.success).toBe(true);
      expect(readFileSync(join(base, "README.md"), "utf8")).toBe("deferred agent work\n");
      expect(readFileSync(join(base, "feature.ts"), "utf8")).toBe("untracked work\n");
    });
  }

  test("a kept checkout with an initialized submodule stays put and does not block", async () => {
    const lib = join(dir, "lib");
    mkdirSync(lib);
    const inLib = (...args: string[]) => execFileSync("git", args, { cwd: lib });
    inLib("init", "-q", "-b", "main");
    writeFileSync(join(lib, "lib.txt"), "lib\n");
    inLib("add", "lib.txt");
    inLib(
      "-c",
      "user.email=t@e.st",
      "-c",
      "user.name=T",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "lib",
    );
    git("checkout", "-q", "main");
    git("-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor");
    git("commit", "-q", "-m", "add submodule");

    const { manager, base } = await baseOnTaskBranch();
    execFileSync(
      "git",
      ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"],
      { cwd: base },
    );
    writeFileSync(join(base, "feature.ts"), "unsaved\n");
    writeFileSync(join(base, "vendor", "lib.txt"), "unsaved in submodule\n");
    await markWorktreeKept(base, "could not commit");

    const alt = `${base}-alt`;
    expect(await manager.ensureBaseWorktree(config())).toBe(alt);
    expect(readFileSync(join(alt, "README.md"), "utf8")).toBe("base\n");
    // Stable on later calls, and the kept checkout is exactly as it was.
    expect(await manager.ensureBaseWorktree(config())).toBe(alt);
    expect(readFileSync(join(base, "feature.ts"), "utf8")).toBe("unsaved\n");
    expect(readFileSync(join(base, "vendor", "lib.txt"), "utf8")).toBe("unsaved in submodule\n");
    expect(
      execFileSync("git", ["branch", "--show-current"], { cwd: base, encoding: "utf8" }).trim(),
    ).toBe("feature/auto");
    expect(await worktreeKeepReason(base)).toBe("could not commit");
  });

  test("a marked but clean checkout is synced in place", async () => {
    const { manager, base } = await baseOnTaskBranch();
    await markWorktreeKept(base, "push failed");

    expect(await manager.ensureBaseWorktree(config())).toBe(base);
    expect(await worktreeKeepReason(base)).toBeUndefined();
    const entries = readdirSync(manager.repoWorktreesDir("app"));
    expect(entries.filter((entry) => entry.startsWith("base-kept-"))).toEqual([]);
  });
});

describe("delivery results across a deferral", () => {
  type State = Parameters<typeof restoreDeliveryCheckpoint>[0];
  const fresh = (): State => ({
    autoReviewOutcome: null,
    briefing: new DeliveryBriefing("implemented"),
  });

  test("findings and remaining work from completed steps reach the resumed publish", async () => {
    const state = fresh();
    const steps: TaskStep<State>[] = [
      {
        name: "verify",
        run: async (current) => {
          current.briefing.setRemainingWork("verify", [
            { requirement: "enable the webhook" } as ReturnType<
              DeliveryBriefing["remainingWork"]
            >[number],
          ]);
        },
      },
      {
        name: "auto-review",
        run: async (current) => {
          current.autoReviewOutcome = { unresolvedFindings: 1, openFindings: "- race" };
        },
      },
      {
        name: "publish",
        run: async () => {
          throw new UsageLimitError("in 2h");
        },
      },
    ];
    await runTaskSteps(withDeliveryCheckpoint(steps, dir, state), state).catch(() => {});

    const resumed = fresh();
    restoreDeliveryCheckpoint(resumed, readDeliveryCheckpoint(dir, 0));
    expect(resumed.autoReviewOutcome).toEqual({ unresolvedFindings: 1, openFindings: "- race" });
    expect(resumed.briefing.remainingWork().map((item) => item.requirement)).toEqual([
      "enable the webhook",
    ]);
  });

  test.each([
    [true, ["commit", "publish"]],
    [false, ["commit", "verify", "auto-review", "publish"]],
  ])("with results restored: %p, runs %p", async (resultsRestored, expected) => {
    const ran: string[] = [];
    const steps: TaskStep<object>[] = ["commit", "verify", "auto-review", "publish"].map(
      (name) => ({
        name,
        run: async () => {
          ran.push(name);
        },
      }),
    );
    await runTaskSteps(skipCompletedSteps(steps, "publish", { resultsRestored }), {});
    expect(ran).toEqual(expected);
  });
});
