import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarnessUnavailableError, UsageLimitError } from "@devintern/agent-harness";
import { runContext } from "../src/lib/cli/context";
import type { ProgramOptions } from "../src/lib/cli/program";
import { loadProjectSettings } from "../src/lib/config/project-settings";
import { RUN_ORIGIN_ENV } from "../src/lib/observability/analytics";
import { taskSteps } from "../src/lib/task/pipeline";
import { reportProcessingFailure } from "../src/lib/task/processing-failure";
import { handleTaskFailure } from "../src/lib/task/task-failure";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import { MarkdownTaskTrackerClient } from "../src/lib/trackers/markdown/markdown-task-tracker-client";
import {
  HARNESS_UNAVAILABLE_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
  WORKER_CHILD_ENV,
} from "../src/lib/worker/usage-limit-protocol";

const ENV_KEYS = [
  WORKER_CHILD_ENV,
  "WEBHOOK_QUEUE_DB",
  RUN_ORIGIN_ENV,
  "TASK_TRACKER",
  "DEVINTERN_WORKSPACE_DIR",
] as const;

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

let dir: string;
let savedEnv: Record<string, string | undefined>;
let savedOptions: ProgramOptions;
let exitSpy: ReturnType<typeof spyOn>;
let logs: string[];
let logSpy: ReturnType<typeof spyOn>;
let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  savedOptions = runContext.options;
  runContext.options = {} as ProgramOptions;
  runContext.activeTaskContext = null;
  dir = mkdtempSync(join(tmpdir(), "deferred-revert-"));
  process.env[WORKER_CHILD_ENV] = "1";
  process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
  delete process.env[RUN_ORIGIN_ENV];
  process.env.TASK_TRACKER = "jira";
  process.env.DEVINTERN_WORKSPACE_DIR = dir;
  writeFileSync(
    join(dir, "workspace.toml"),
    '[trackers.jira.projects.PROJ]\nin_progress_status = "In Progress"\ntodo_status = "Ready"\n',
  );
  exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitCalled(code);
  }) as typeof process.exit);
  logs = [];
  const capture = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  logSpy = spyOn(console, "log").mockImplementation(capture);
  warnSpy = spyOn(console, "warn").mockImplementation(capture);
});

afterEach(() => {
  exitSpy.mockRestore();
  logSpy.mockRestore();
  warnSpy.mockRestore();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  runContext.options = savedOptions;
  runContext.activeTaskContext = null;
  rmSync(dir, { recursive: true, force: true });
});

const inProgressStep = taskSteps.find((step) => step.name === "in-progress")!;

/** Run the pipeline's real In Progress step for a markdown task in `status: todo`. */
async function startMarkdownTask(): Promise<{ file: string; key: string }> {
  const file = join(dir, "TASK-1.md");
  writeFileSync(file, "---\nstatus: todo\n---\n\n# Do the thing\n");
  const tracker = new MarkdownTaskTrackerClient({ cwd: dir });
  const task = await tracker.getTask(file);
  runContext.activeTaskContext = {
    taskKey: task.key,
    tracker,
    projectKey: "",
    movedToInProgress: false,
  };
  await inProgressStep.run({
    tracker,
    task,
    workflowKey: task.key,
    projectSettings: null,
    projectKey: "",
  } as unknown as Parameters<typeof inProgressStep.run>[0]);
  expect(readFileSync(file, "utf8")).toContain("status: In Progress");
  // Only a deferral restores the file; a failed run leaves it In Progress.
  expect(runContext.activeTaskContext.movedToInProgress).toBe(false);
  expect(runContext.activeTaskContext.restoreStatus).toBe("todo");
  return { file, key: task.key };
}

/** A non-markdown tracker fake that records transitions and comments. */
function fakeTracker() {
  const transitions: string[] = [];
  const comments: unknown[] = [];
  const tracker = {
    transitionStatus: async (_key: string, status: string) => {
      transitions.push(status);
    },
    postComment: async (_key: string, body: unknown) => {
      comments.push(body);
    },
  } as unknown as TaskTrackerClient;
  return { tracker, transitions, comments };
}

async function fail(error: unknown, taskKey: string): Promise<number | undefined> {
  const thrown = await handleTaskFailure(error, { taskKey, taskIndex: 0, totalTasks: 1 }).catch(
    (caught: unknown) => caught,
  );
  expect(thrown).toBeInstanceOf(ExitCalled);
  return (thrown as ExitCalled).code;
}

const startFailure = () =>
  new HarnessUnavailableError("Claude Code could not start: exited with code 1");

describe("a deferred worker run returns the ticket to its ready status", () => {
  test("agent start failure on markdown restores the previous status", async () => {
    const { file, key } = await startMarkdownTask();
    expect(await fail(startFailure(), key)).toBe(HARNESS_UNAVAILABLE_EXIT_CODE);
    expect(readFileSync(file, "utf8")).toContain("status: todo");
    expect(logs.some((line) => line.includes(`Moved ${key} back to 'todo'`))).toBe(true);
  });

  test("usage limit on markdown restores the previous status", async () => {
    const { file, key } = await startMarkdownTask();
    expect(await fail(new UsageLimitError("in 2h"), key)).toBe(USAGE_LIMIT_EXIT_CODE);
    expect(readFileSync(file, "utf8")).toContain("status: todo");
  });

  test("agent start failure on a remote tracker moves back to the project's To Do status", async () => {
    const { tracker, transitions, comments } = fakeTracker();
    runContext.activeTaskContext = {
      taskKey: "PROJ-1",
      tracker,
      projectKey: "PROJ",
      movedToInProgress: false,
    };
    await inProgressStep.run({
      tracker,
      task: { key: "PROJ-1", raw: {} },
      workflowKey: "PROJ-1",
      projectSettings: loadProjectSettings(),
      projectKey: "PROJ",
    } as unknown as Parameters<typeof inProgressStep.run>[0]);
    expect(transitions).toEqual(["In Progress"]);
    expect(await fail(startFailure(), "PROJ-1")).toBe(HARNESS_UNAVAILABLE_EXIT_CODE);
    expect(transitions).toEqual(["In Progress", "Ready"]);
    expect(comments).toEqual([]);
  });

  test("leaves the ticket alone when it was never moved to In Progress", async () => {
    const { tracker, transitions } = fakeTracker();
    runContext.activeTaskContext = {
      taskKey: "PROJ-2",
      tracker,
      projectKey: "PROJ",
      movedToInProgress: false,
    };
    expect(await fail(startFailure(), "PROJ-2")).toBe(HARNESS_UNAVAILABLE_EXIT_CODE);
    expect(transitions).toEqual([]);
  });

  test("a failing transition is logged and does not change the exit", async () => {
    const tracker = {
      transitionStatus: async () => {
        throw new Error("403 Forbidden");
      },
    } as unknown as TaskTrackerClient;
    runContext.activeTaskContext = {
      taskKey: "PROJ-3",
      tracker,
      projectKey: "PROJ",
      movedToInProgress: true,
    };
    expect(await fail(startFailure(), "PROJ-3")).toBe(HARNESS_UNAVAILABLE_EXIT_CODE);
    expect(logs.some((line) => line.includes("Failed to move PROJ-3 back"))).toBe(true);
  });
});

describe("a failed markdown run keeps its In Progress status", () => {
  test("a generic failure on a polled markdown task leaves the file In Progress", async () => {
    const { file, key } = await startMarkdownTask();
    expect(await fail(new Error("agent blew up"), key)).toBe(1);
    // Moving it back would change the file's mtime (its dedupe stamp) and
    // re-admit a task that always fails on every poll.
    expect(readFileSync(file, "utf8")).toContain("status: In Progress");
  });

  test("an interrupted markdown run leaves the file In Progress", async () => {
    const { file, key } = await startMarkdownTask();
    await reportProcessingFailure(key, "Processing was interrupted (SIGINT)");
    expect(readFileSync(file, "utf8")).toContain("status: In Progress");
  });
});
