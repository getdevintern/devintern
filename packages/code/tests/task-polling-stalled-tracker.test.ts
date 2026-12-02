import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { TaskPollingAcquirer } from "../src/lib/acquirers/task-polling";
import type { ReadyTask } from "../src/lib/acquirers/task-polling";
import { PollPhaseTimeoutError, withPollDeadline } from "../src/lib/acquirers/poll-deadline";
import { WorkerState } from "../src/lib/state/worker-state";
import { WebhookQueue } from "../src/lib/state/webhook-queue";

/** A tracker request that never answers (a stalled connection). */
function never<T>(): Promise<T> {
  // oxlint-disable-next-line promise/avoid-new -- a promise that never settles.
  return new Promise<T>(() => {});
}

describe("withPollDeadline", () => {
  test("passes a result through before the deadline", async () => {
    expect(await withPollDeadline(Promise.resolve(7), 1_000, "task search")).toBe(7);
  });

  test("rejects with the phase named once the deadline passes", async () => {
    const error = await withPollDeadline(never(), 10, "task search").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PollPhaseTimeoutError);
    expect((error as Error).message).toContain("did not answer the task search");
  });
});

describe("TaskPollingAcquirer with a stalled tracker request", () => {
  let dbPath: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;

  beforeEach(() => {
    dbPath = join(tmpdir(), `acq-stall-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
  });

  afterEach(() => {
    workerState.close();
    queue.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });

  // Golden-path regression (code-v2.36.0): one GitHub search that never
  // answered held the poller's busy gate, so every later tick returned at once
  // and the labelled issue was never picked up, with nothing in the journal.
  test("a hung search fails the tick with a log line and the next tick picks the task up", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    const executed: string[] = [];
    const task: ReadyTask = { key: "126", updated: "2026-12-02T16:15:31Z" };
    let searches = 0;
    const acquirer = new TaskPollingAcquirer({
      trackerType: "github",
      query: "is:open label:e2e",
      intervalSeconds: 5,
      phaseTimeoutMs: 20,
      detector: {
        source: "github",
        async changesSince() {
          return { changed: true, nextCursor: String(Date.now()) };
        },
      },
      workerState,
      queue,
      searchTasks: () => {
        searches++;
        return searches === 1 ? never() : Promise.resolve({ tasks: [task] });
      },
      executeTask: async (key) => {
        executed.push(key);
        return true;
      },
    });
    try {
      await acquirer.tick();
      expect(executed).toEqual([]);
      // The cursor is kept, so the change is detected again.
      expect(workerState.getCursor("github")).toBeNull();
      const warnings = warn.mock.calls.map((call) => String(call[0]));
      expect(warnings).toEqual([
        "⚠️  [poll:github] polling tick failed: the tracker did not answer the task search within 0.02s; " +
          "abandoned this poll (nothing was picked up), the next poll retries",
      ]);

      await acquirer.tick();
      expect(executed).toEqual(["126"]);
      expect(searches).toBe(2);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  test("a hung change detection does not hold later ticks", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    const executed: string[] = [];
    let detections = 0;
    const acquirer = new TaskPollingAcquirer({
      trackerType: "github",
      query: "is:open label:e2e",
      intervalSeconds: 5,
      phaseTimeoutMs: 20,
      detector: {
        source: "github",
        changesSince() {
          detections++;
          return detections === 1 ? never() : Promise.resolve({ changed: true, nextCursor: "1" });
        },
      },
      workerState,
      queue,
      searchTasks: async () => ({ tasks: [{ key: "7", updated: "a" }] }),
      executeTask: async (key) => {
        executed.push(key);
        return true;
      },
    });
    try {
      await acquirer.tick();
      expect(String(warn.mock.calls[0]?.[0])).toContain("did not answer the change detection");
      await acquirer.tick();
      expect(executed).toEqual(["7"]);
      expect(workerState.getCursor("github")?.cursorValue).toBe("1");
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});
