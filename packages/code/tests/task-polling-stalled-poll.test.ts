import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { POLL_STALL_NOTICE_MS, TaskPollingAcquirer } from "../src/lib/acquirers/task-polling";
import type { ReadyTask } from "../src/lib/acquirers/task-polling";
import { WorkerState } from "../src/lib/state/worker-state";
import { WebhookQueue } from "../src/lib/state/webhook-queue";

/** Deterministic synchronization gate for tests (preferred over sleeps). */
function gate<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  // oxlint-disable-next-line promise/avoid-new -- test synchronization gate.
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("TaskPollingAcquirer while a tracker request does not return", () => {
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

  // Golden-path failure (code-v2.36.0): the worker logged its poll banner and
  // then nothing for 300 s. A search that never answers holds the poll gate,
  // and every later tick used to return without a word.
  test("a skipped tick says once that pickups wait on the stalled poll, then resumes", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    let now = 1_000_000;
    const search = gate<{ tasks: ReadyTask[] }>();
    const executed: string[] = [];
    const acquirer = new TaskPollingAcquirer({
      trackerType: "github",
      query: "is:open label:e2e",
      intervalSeconds: 5,
      detector: {
        source: "github",
        changesSince: async () => ({ changed: true, nextCursor: "1" }),
      },
      workerState,
      queue,
      searchTasks: () => search.promise,
      executeTask: async (key) => {
        executed.push(key);
        return true;
      },
      now: () => now,
    });
    const stallLines = () =>
      warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("⏳"));

    try {
      const first = acquirer.tick();
      await Bun.sleep(0);

      // Still inside the notice window: skipped quietly.
      now += POLL_STALL_NOTICE_MS - 1;
      await acquirer.tick();
      expect(stallLines()).toEqual([]);

      now += 1;
      await acquirer.tick();
      now += 5_000;
      await acquirer.tick();
      expect(stallLines()).toEqual([
        "⏳ [poll:github] no new tasks are picked up: the poll started 60s ago is still waiting on the tracker; polling resumes when it returns or fails",
      ]);

      search.resolve({ tasks: [{ key: "126", updated: "2026-12-02T16:15:31Z" }] });
      await first;
      expect(executed).toEqual(["126"]);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  test("a later stall is reported again", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let now = 0;
    let search = gate<{ tasks: ReadyTask[] }>();
    const acquirer = new TaskPollingAcquirer({
      trackerType: "github",
      query: "is:open",
      intervalSeconds: 5,
      detector: {
        source: "github",
        changesSince: async () => ({ changed: true, nextCursor: "1" }),
      },
      workerState,
      queue,
      searchTasks: () => search.promise,
      executeTask: async () => true,
      now: () => now,
    });

    try {
      for (let round = 0; round < 2; round++) {
        const running = acquirer.tick();
        await Bun.sleep(0);
        now += POLL_STALL_NOTICE_MS;
        await acquirer.tick();
        search.resolve({ tasks: [] });
        await running;
        search = gate();
      }
      expect(warn.mock.calls.filter((call) => String(call[0]).includes("⏳"))).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });
});
