/**
 * Pipeline-level coverage for a run whose branch was pushed but whose PR could
 * not be created: the harness leaves `prDeliveryFailure` on the active task
 * context and the pipeline must record the run `failed`, hand that status to
 * the worker through the hint file, keep a markdown task out of Done, and still
 * run the actioned and retry-state bookkeeping.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PR_DELIVERY_FAILED_REASON_PREFIX } from "../src/lib/agent/implementation-outcome";
import { runContext } from "../src/lib/cli/context";
import type { PrDeliveryFailure } from "../src/lib/cli/context";
import { RUN_ORIGIN_ENV } from "../src/lib/observability/analytics";
import { getRetryState, recordIncompleteAttempt } from "../src/lib/state/retry-state";
import {
  RunStore,
  beginRun,
  getActiveRunContext,
  noteRunFailure,
} from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { prDeliveryFailuresKey } from "../src/lib/task/actioned-without-pr";
import { settleImplementationRun } from "../src/lib/task/pipeline";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import { MarkdownTaskTrackerClient } from "../src/lib/trackers/markdown/markdown-task-tracker-client";
import { RUN_OUTCOME_FILE_ENV } from "../src/lib/worker/run-outcome-protocol";
import { ACTIONED_SOURCE_ENV } from "../src/lib/workspace/env";

const SOURCE = "test-pr-delivery";
const ENV_KEYS = [RUN_ORIGIN_ENV, RUN_OUTCOME_FILE_ENV, ACTIONED_SOURCE_ENV] as const;

let workDir: string;
let savedEnv: Record<string, string | undefined>;

const task = {
  key: "PROJ-PR",
  summary: "Ship it",
  status: "In Progress",
  labels: [],
  updated: "2026-11-18T00:00:00.000Z",
};

function trackerStub(): TaskTrackerClient {
  return {
    getTask: async () => task,
    extractDescriptionText: () => "description",
  } as unknown as TaskTrackerClient;
}

function markdownTrackerStub(doneCalls: string[]): MarkdownTaskTrackerClient {
  const tracker = new MarkdownTaskTrackerClient({ tasksDirectory: workDir });
  tracker.markDoneIfSuccessful = async (taskKey: string) => {
    doneCalls.push(taskKey);
  };
  tracker.getTask = async () => task as never;
  tracker.extractDescriptionText = () => "description";
  return tracker;
}

function startRun(taskKey: string, prDeliveryFailure: PrDeliveryFailure): number {
  beginRun({ origin: "task", taskKey });
  runContext.activeTaskContext = {
    taskKey,
    tracker: trackerStub(),
    projectKey: "PROJ",
    movedToInProgress: true,
    prDeliveryFailure,
    ...(prDeliveryFailure.permanent ? {} : { prCreationFailure: prDeliveryFailure.message }),
  };
  recordIncompleteAttempt(taskKey, "jira", "description");
  return getActiveRunContext()!.id;
}

function readRun(runId: number) {
  const store = new RunStore();
  try {
    return store.getRun(runId);
  } finally {
    store.close();
  }
}

function readHint(): { status: string; reason?: string; prFailureCode?: string } {
  return JSON.parse(readFileSync(join(workDir, "outcome.json"), "utf8")) as {
    status: string;
    reason?: string;
    prFailureCode?: string;
  };
}

function workerMeta(taskKey: string): { failures: string | null; actioned: boolean } {
  const state = new WorkerState();
  try {
    return {
      failures: state.getMeta(prDeliveryFailuresKey(SOURCE, taskKey)),
      actioned: state.getTaskActioned(SOURCE, taskKey) !== null,
    };
  } finally {
    state.close();
  }
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "pipeline-pr-delivery-"));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env[RUN_ORIGIN_ENV] = "worker";
  process.env[RUN_OUTCOME_FILE_ENV] = join(workDir, "outcome.json");
  process.env[ACTIONED_SOURCE_ENV] = SOURCE;
});

afterEach(() => {
  runContext.activeTaskContext = null;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(workDir, { recursive: true, force: true });
});

describe("settleImplementationRun with a PR delivery failure", () => {
  test("permanent failure: run failed, hint failed, ticket marked actioned", async () => {
    const runId = startRun("PROJ-PERM", { message: "422 validation failed", permanent: true });

    await settleImplementationRun({
      tracker: trackerStub(),
      task: task as never,
      workflowKey: "PROJ-PERM",
      taskDir: workDir,
      incomplete: false,
      outcome: undefined,
    });

    const run = readRun(runId);
    expect(run?.status).toBe("failed");
    expect(run?.outcomeReason).toBe(`${PR_DELIVERY_FAILED_REASON_PREFIX}422 validation failed`);
    expect(readHint()).toEqual({
      status: "failed",
      reason: `${PR_DELIVERY_FAILED_REASON_PREFIX}422 validation failed`,
    });
    // No prCreationFailure: no retry counter, ticket recorded as actioned.
    expect(workerMeta("PROJ-PERM")).toEqual({ failures: null, actioned: true });
    expect(getRetryState("PROJ-PERM")).toBeNull();
    expect(runContext.activeTaskContext).toBeNull();
  });

  test("a structured PR failure code is carried on the run outcome hint", async () => {
    const runId = startRun("PROJ-CODE", {
      message: "GitHub client not configured",
      permanent: true,
      failureCode: "github_not_configured",
    });

    await settleImplementationRun({
      tracker: trackerStub(),
      task: task as never,
      workflowKey: "PROJ-CODE",
      taskDir: workDir,
      incomplete: false,
      outcome: undefined,
    });

    expect(readRun(runId)?.status).toBe("failed");
    expect(readHint()).toEqual({
      status: "failed",
      reason: `${PR_DELIVERY_FAILED_REASON_PREFIX}GitHub client not configured`,
      prFailureCode: "github_not_configured",
    });
  });

  test("retryable failure: run failed, prCreationFailure counted, ticket left unmarked", async () => {
    const runId = startRun("PROJ-RETRY", { message: "502 bad gateway", permanent: false });

    await settleImplementationRun({
      tracker: trackerStub(),
      task: task as never,
      workflowKey: "PROJ-RETRY",
      taskDir: workDir,
      incomplete: false,
      outcome: undefined,
    });

    const run = readRun(runId);
    expect(run?.status).toBe("failed");
    expect(run?.outcomeReason).toBe(`${PR_DELIVERY_FAILED_REASON_PREFIX}502 bad gateway`);
    expect(readHint().status).toBe("failed");
    // recordActionedWithoutPr received prCreationFailure: first attempt counted.
    expect(workerMeta("PROJ-RETRY")).toEqual({ failures: "1", actioned: false });
    expect(getRetryState("PROJ-RETRY")).toBeNull();
  });

  test("markdown tracker is not marked Done when delivery failed", async () => {
    const doneCalls: string[] = [];
    const runId = startRun("PROJ-MD", { message: "push rejected PR", permanent: true });

    await settleImplementationRun({
      tracker: markdownTrackerStub(doneCalls),
      task: task as never,
      workflowKey: "PROJ-MD",
      taskDir: workDir,
      incomplete: false,
      outcome: undefined,
    });

    expect(doneCalls).toEqual([]);
    expect(readRun(runId)?.status).toBe("failed");
    expect(readHint().status).toBe("failed");
  });

  test("markdown tracker is marked Done and run succeeds without a delivery failure", async () => {
    const doneCalls: string[] = [];
    beginRun({ origin: "task", taskKey: "PROJ-MD-OK" });
    const runId = getActiveRunContext()!.id;

    await settleImplementationRun({
      tracker: markdownTrackerStub(doneCalls),
      task: task as never,
      workflowKey: "PROJ-MD-OK",
      taskDir: workDir,
      incomplete: false,
      outcome: undefined,
    });

    expect(doneCalls).toEqual(["PROJ-MD-OK"]);
    expect(readRun(runId)?.status).toBe("succeeded");
    expect(readHint()).toEqual({ status: "succeeded" });
  });
});

describe("settleImplementationRun for a stacked run whose base closed", () => {
  test("the escalation names the closed base and what to do", async () => {
    beginRun({ origin: "task", taskKey: "PROJ-STACK" });
    const runId = getActiveRunContext()!.id;
    const reason =
      "stacked base PROJ-A PR #601 (branch 'feature/a') was closed without merging, so this run has no base to open its PR against. Reopen and merge PR #601, or re-queue PROJ-A (`devintern worker add --resume PROJ-A`), then re-run this task.";
    runContext.activeTaskContext = {
      taskKey: "PROJ-STACK",
      tracker: trackerStub(),
      projectKey: "PROJ",
      movedToInProgress: true,
      stackBlocked: reason,
    };

    await settleImplementationRun({
      tracker: trackerStub(),
      task: task as never,
      workflowKey: "PROJ-STACK",
      taskDir: workDir,
      incomplete: true,
      outcome: undefined,
    });

    const run = readRun(runId);
    expect(run?.status).toBe("escalated");
    expect(run?.outcomeReason).toBe(`implementation handed back to a human: ${reason}`);
    expect(readHint().status).toBe("escalated");
  });

  test("escalates even when no incomplete summary was written (halt during shutdown)", async () => {
    beginRun({ origin: "task", taskKey: "PROJ-STACK2" });
    const runId = getActiveRunContext()!.id;
    const reason = "stacked base PROJ-A PR #601 (branch 'feature/a') was closed without merging";
    runContext.activeTaskContext = {
      taskKey: "PROJ-STACK2",
      tracker: trackerStub(),
      projectKey: "PROJ",
      movedToInProgress: true,
      stackBlocked: reason,
    };

    await settleImplementationRun({
      tracker: trackerStub(),
      task: task as never,
      workflowKey: "PROJ-STACK2",
      taskDir: workDir,
      incomplete: false,
      outcome: undefined,
    });

    const run = readRun(runId);
    expect(run?.status).toBe("escalated");
    expect(run?.outcomeReason).toBe(`implementation handed back to a human: ${reason}`);
    // Not settled through the delivered path: the ticket is not marked actioned.
    expect(workerMeta("PROJ-STACK2").actioned).toBe(false);
  });
});

describe("settleImplementationRun for a delivery halt", () => {
  function startHalted(taskKey: string, deliveryHalt: string | undefined): number {
    beginRun({ origin: "task", taskKey });
    const runId = getActiveRunContext()!.id;
    runContext.activeTaskContext = {
      taskKey,
      tracker: trackerStub(),
      projectKey: "PROJ",
      movedToInProgress: true,
      ...(deliveryHalt === undefined ? {} : { deliveryHalt }),
    };
    return runId;
  }

  test("escalates and keeps a markdown task out of Done when the summary file is missing", async () => {
    const doneCalls: string[] = [];
    const runId = startHalted("PROJ-HALT", "Verification failed twice: ENOSPC");

    await settleImplementationRun({
      tracker: markdownTrackerStub(doneCalls),
      task: task as never,
      workflowKey: "PROJ-HALT",
      taskDir: workDir,
      incomplete: false,
      outcome: undefined,
    });

    const run = readRun(runId);
    expect(run?.status).toBe("escalated");
    expect(run?.outcomeReason).toBe("implementation incomplete; handed back to a human");
    expect(doneCalls).toEqual([]);
  });

  test("a failure noted at the verify stage still wins over the default class", async () => {
    const runId = startHalted("PROJ-HALT2", "Verification failed twice");
    noteRunFailure({ outcomeClass: "internal", stage: "verify", cause: "ENOSPC" });

    await settleImplementationRun({
      tracker: trackerStub(),
      task: task as never,
      workflowKey: "PROJ-HALT2",
      taskDir: workDir,
      incomplete: true,
      outcome: undefined,
    });

    const run = readRun(runId);
    expect(run?.status).toBe("escalated");
    expect(run?.outcomeClass).toBe("internal");
    expect(run?.outcomeReason).toBe("verify: ENOSPC");
  });

  test("without a halt a clean run still succeeds and marks the markdown task Done", async () => {
    const doneCalls: string[] = [];
    const runId = startHalted("PROJ-OK", undefined);

    await settleImplementationRun({
      tracker: markdownTrackerStub(doneCalls),
      task: task as never,
      workflowKey: "PROJ-OK",
      taskDir: workDir,
      incomplete: false,
      outcome: undefined,
    });

    expect(readRun(runId)?.status).toBe("succeeded");
    expect(doneCalls).toEqual(["PROJ-OK"]);
  });
});

describe("settleImplementationRun for a no-change run accepted on a noop marker", () => {
  test("records a succeeded run whose reason starts with noop:", async () => {
    const doneCalls: string[] = [];
    beginRun({ origin: "local", taskKey: "local-already-done" });
    const runId = getActiveRunContext()!.id;
    runContext.activeTaskContext = {
      taskKey: "local-already-done",
      tracker: trackerStub(),
      projectKey: "local",
      movedToInProgress: false,
      noopDeliveryReason: "noop: Already implemented by #283",
    };

    await settleImplementationRun({
      tracker: markdownTrackerStub(doneCalls),
      task: task as never,
      workflowKey: "local-already-done",
      taskDir: workDir,
      incomplete: false,
      outcome: { status: "noop", reason: "Already implemented by #283" },
    });

    const run = readRun(runId);
    expect(run?.status).toBe("succeeded");
    expect(run?.outcomeReason).toBe("noop: Already implemented by #283");
    expect(readHint()).toEqual({
      status: "succeeded",
      reason: "noop: Already implemented by #283",
    });
    expect(doneCalls).toEqual(["local-already-done"]);
  });

  test("a noop marker without a no-change delivery keeps a plain success", async () => {
    beginRun({ origin: "task", taskKey: "PROJ-NOOP" });
    const runId = getActiveRunContext()!.id;

    await settleImplementationRun({
      tracker: trackerStub(),
      task: task as never,
      workflowKey: "PROJ-NOOP",
      taskDir: workDir,
      incomplete: false,
      outcome: { status: "noop", reason: "main is green" },
    });

    const run = readRun(runId);
    expect(run?.status).toBe("succeeded");
    expect(run?.outcomeReason).toBeUndefined();
  });

  test("a noop marker on a run with git off records a noop: reason", async () => {
    beginRun({ origin: "scheduled", taskKey: "auto-watch" });
    const runId = getActiveRunContext()!.id;
    const previous = runContext.options;
    runContext.options = { ...previous, git: false, autoCommit: true };
    try {
      await settleImplementationRun({
        tracker: trackerStub(),
        task: task as never,
        workflowKey: "auto-watch",
        taskDir: workDir,
        incomplete: false,
        outcome: { status: "noop", reason: "nothing stuck" },
      });
    } finally {
      runContext.options = previous;
    }

    expect(readRun(runId)?.outcomeReason).toBe("noop: nothing stuck");
  });

  test("a done marker on a run with git off keeps a plain success, outside the noop: prefix", async () => {
    beginRun({ origin: "scheduled", taskKey: "auto-report" });
    const runId = getActiveRunContext()!.id;
    const previous = runContext.options;
    runContext.options = { ...previous, git: false, autoCommit: true };
    try {
      await settleImplementationRun({
        tracker: trackerStub(),
        task: task as never,
        workflowKey: "auto-report",
        taskDir: workDir,
        incomplete: false,
        outcome: { status: "done" },
      });
    } finally {
      runContext.options = previous;
    }

    const run = readRun(runId);
    expect(run?.status).toBe("succeeded");
    expect(run?.outcomeReason).toBeUndefined();
  });
});

describe("settleImplementationRun for a markdown file outside MARKDOWN_TASKS_DIR", () => {
  async function settleFileRun(
    taskKey: string,
    options: { deleteFile?: boolean; tasksDirectory?: string } = {},
  ) {
    const injectedDir = join(workDir, "injected");
    mkdirSync(injectedDir);
    const filePath = join(injectedDir, `${taskKey}.md`);
    writeFileSync(filePath, "---\nstatus: To Do\n---\n\n# Add a note\n");
    const tracker = new MarkdownTaskTrackerClient({ tasksDirectory: options.tasksDirectory });
    const fileTask = await tracker.getTask(filePath);
    if (options.deleteFile) rmSync(filePath);

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      beginRun({ origin: "local", taskKey });
      await settleImplementationRun({
        tracker,
        task: fileTask,
        workflowKey: fileTask.key,
        taskDir: workDir,
        incomplete: false,
        // A blocked run skips the Done write, which needs the file to exist.
        outcome: options.deleteFile ? { status: "blocked", reason: "file gone" } : undefined,
      });
      const warnings = warn.mock.calls.map((call) => String(call[0])).join("\n");
      const state = new WorkerState();
      try {
        return { warnings, marker: state.getTaskActioned(SOURCE, fileTask.key) };
      } finally {
        state.close();
      }
    } finally {
      warn.mockRestore();
    }
  }

  test.each([
    ["without a tasks directory", undefined],
    ["with an unrelated tasks directory", "tasks"],
  ])("records a verified marker without a read warning %s", async (_name, dir) => {
    const { warnings, marker } = await settleFileRun("local-file-run", {
      tasksDirectory: dir && join(workDir, dir),
    });

    expect(marker?.verified).toBe(true);
    expect(warnings).not.toContain("[actioned] could not read");
  });

  test("a file deleted mid-run still records an unverified marker and warns", async () => {
    const { warnings, marker } = await settleFileRun("local-file-gone", { deleteFile: true });

    expect(marker?.verified).toBe(false);
    expect(warnings).toContain("[actioned] could not read local-file-gone");
    expect(warnings).toContain("File not found");
  });
});
