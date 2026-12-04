import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { WAIT_CANCELLED_EXIT_CODE, WAIT_TIMEOUT_EXIT_CODE } from "../src/lib/workspace/task-wait";
import {
  parseWorkerWaitArgs,
  runWorkerWait,
  WAIT_USAGE_EXIT_CODE,
} from "../src/lib/workspace/wait-command";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

describe("worker wait argument parsing", () => {
  test("defaults to --all and parses --any, --timeout, --json", () => {
    expect(parseWorkerWaitArgs(["k1", "k2"])).toEqual({
      kind: "wait",
      options: { taskKeys: ["k1", "k2"], mode: "all", json: false },
    });
    expect(parseWorkerWaitArgs(["k1", "--any", "--timeout", "30", "--json"])).toEqual({
      kind: "wait",
      options: { taskKeys: ["k1"], mode: "any", timeoutSeconds: 30, json: true },
    });
  });

  test("rejects no keys, --any with --all, and a bad timeout", () => {
    expect(parseWorkerWaitArgs([]).kind).toBe("error");
    expect(parseWorkerWaitArgs(["k", "--any", "--all"]).kind).toBe("error");
    expect(parseWorkerWaitArgs(["k", "--timeout", "soon"]).kind).toBe("error");
    expect(parseWorkerWaitArgs(["k", "--timeout", "-1"]).kind).toBe("error");
    expect(parseWorkerWaitArgs(["--help"]).kind).toBe("help");
  });
});

describe("runWorkerWait", () => {
  let dir: string;
  let configPath: string;
  let store: InjectedTaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "worker-wait-"));
    configPath = join(dir, "workspace.toml");
    writeFileSync(configPath, WORKSPACE_TOML);
    // A live worker lock, so pending rows are waited on.
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    store = new InjectedTaskStore(workspaceDbPath(dir));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function enqueue(taskKey: string) {
    return store.enqueue({
      taskKey,
      repo: "backend",
      title: taskKey,
      body: "",
      taskFile: join(dir, `${taskKey}.md`),
    }).task;
  }

  /** Claim the oldest pending row and finish it with a run that opened a PR. */
  function settleWithPr(outcome: "done" | "failed", message?: string) {
    const claimed = store.claimNext()!;
    const runs = new RunStore(workspaceDbPath(dir));
    try {
      const id = runs.createRun({
        origin: "local",
        tracker: "local",
        taskKey: claimed.taskKey,
        repo: "backend",
        branch: `feature/${claimed.taskKey}`,
      });
      if (outcome === "done") {
        runs.setRunPr(id, {
          url: `https://github.com/acme/backend/pull/${claimed.id}`,
          prNumber: claimed.id,
        });
      }
      runs.finishRun(id, outcome === "done" ? "succeeded" : "failed");
    } finally {
      runs.close();
    }
    store.finish(claimed.id, outcome, message);
    return claimed;
  }

  async function wait(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runWorkerWait(["--workspace", configPath, ...args], {
      log: (message) => out.push(message),
      error: (message) => err.push(message),
      waitPollIntervalMs: 10,
    });
    return { code, out, err };
  }

  test("--all waits for every task and reports each result", async () => {
    enqueue("local-a");
    enqueue("local-b");
    const settle = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      settleWithPr("done");
      await new Promise((resolve) => setTimeout(resolve, 30));
      settleWithPr("done");
    })();
    const result = await wait(["local-a", "local-b", "--json"]);
    await settle;
    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(1);
    const parsed = JSON.parse(result.out[0]!);
    expect(parsed.timedOut).toBe(false);
    expect(parsed.tasks).toEqual([
      expect.objectContaining({
        taskKey: "local-a",
        status: "done",
        result: expect.objectContaining({ outcome: "pr_opened", branch: "feature/local-a" }),
      }),
      expect.objectContaining({
        taskKey: "local-b",
        status: "done",
        result: expect.objectContaining({ outcome: "pr_opened" }),
      }),
    ]);
    expect(result.err.join("\n")).toContain("Waiting for 2 tasks");
  });

  test("--any returns when the first task settles and lists the others as in flight", async () => {
    enqueue("local-a");
    enqueue("local-b");
    const settle = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      settleWithPr("failed", "verify: tests failed");
    })();
    const result = await wait(["local-a", "local-b", "--any", "--json"]);
    await settle;
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.out[0]!);
    expect(parsed).toEqual({
      tasks: [
        {
          taskKey: "local-a",
          status: "failed",
          error: "verify: tests failed",
          result: expect.objectContaining({ outcome: "failed", error: "verify: tests failed" }),
        },
        { taskKey: "local-b", status: "pending" },
      ],
      timedOut: false,
      errorCode: "task_failed",
      nextSteps: [
        expect.objectContaining({
          id: "show-task",
          command: expect.stringMatching(/^devintern worker task show local-a --json --workspace /),
        }),
        expect.objectContaining({
          id: "resume-task",
          command: expect.stringMatching(/^devintern worker add --resume local-a --json/),
        }),
      ],
    });
  });

  test("times out with a distinct exit code", async () => {
    enqueue("local-slow");
    const result = await wait(["local-slow", "--timeout", "1", "--json"]);
    expect(result.code).toBe(WAIT_TIMEOUT_EXIT_CODE);
    expect(JSON.parse(result.out[0]!)).toEqual({
      tasks: [
        {
          taskKey: "local-slow",
          status: "pending",
          error: expect.stringContaining("Timed out after 1s"),
        },
      ],
      timedOut: true,
      errorCode: "wait_timeout",
      nextSteps: [
        expect.objectContaining({
          id: "wait",
          command: expect.stringMatching(/^devintern worker wait local-slow --json --workspace /),
        }),
      ],
    });
    expect(result.err.join("\n")).toContain("raise --timeout");
  });

  test("unknown keys fail before waiting and are all listed", async () => {
    enqueue("local-a");
    const result = await wait(["local-a", "local-nope", "local-gone", "--json"]);
    expect(result.code).toBe(WAIT_USAGE_EXIT_CODE);
    expect(result.err[0]).toContain("Unknown ad-hoc task keys: local-nope, local-gone");
    expect(JSON.parse(result.out[0]!)).toMatchObject({
      tasks: [],
      timedOut: false,
      unknown: ["local-nope", "local-gone"],
      error: "Unknown ad-hoc task keys: local-nope, local-gone",
      errorCode: "not_found",
      nextSteps: [
        expect.objectContaining({
          command: expect.stringContaining("devintern worker queue --json"),
        }),
      ],
    });
  });

  test("mixed outcomes: a failure wins over a cancellation; cancelled alone exits 3", async () => {
    enqueue("local-ok");
    enqueue("local-bad");
    enqueue("local-cancel");
    settleWithPr("done");
    settleWithPr("failed", "boom");
    store.cancel("local-cancel", { actor: "cli" });

    const mixed = await wait(["local-ok", "local-bad", "local-cancel"]);
    expect(mixed.code).toBe(1);
    expect(mixed.out.join("\n")).toContain("✅ local-ok finished.");
    expect(mixed.out.join("\n")).toContain("Outcome: PR opened");
    expect(mixed.err.join("\n")).toContain("❌ local-bad failed: boom");

    const cancelled = await wait(["local-ok", "local-cancel"]);
    expect(cancelled.code).toBe(WAIT_CANCELLED_EXIT_CODE);
    expect(cancelled.err.join("\n")).toContain("⛔ local-cancel was cancelled.");

    expect((await wait(["local-ok"])).code).toBe(0);
  });

  test("a pending task with no worker fails fast", async () => {
    rmSync(join(dir, ".worker.lock"));
    enqueue("local-orphan");
    const result = await wait(["local-orphan", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out[0]!).tasks[0]).toEqual({
      taskKey: "local-orphan",
      status: "failed",
      error: "The worker stopped before the task finished.",
    });
  });
});
