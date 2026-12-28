/**
 * Trello card search can lag behind the board actions feed: the acquirer must
 * keep searching for a bounded window (see `createTrelloChangeDetector`).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  createTrelloChangeDetector,
  DELTA_LOOKBACK_MS,
} from "../src/lib/acquirers/change-detector";
import { TaskPollingAcquirer } from "../src/lib/acquirers/task-polling";
import type { ReadyTask } from "../src/lib/acquirers/task-polling";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

describe("Trello polling with a lagging card search", () => {
  let dir: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;
  let now: number;
  let newestAction: string;
  let listed: ReadyTask[];
  let searchFails: boolean;
  let searches: number;
  let executed: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trello-rescan-"));
    open();
    now = 1_000_000;
    newestAction = "action-1";
    listed = [];
    searchFails = false;
    searches = 0;
    executed = [];
    // A caught-up worker: the card's action is newer than this cursor.
    workerState.setCursor("trello", "action-0");
  });

  afterEach(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });

  function open(): void {
    const dbPath = join(dir, "queue.db");
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
  }

  function close(): void {
    workerState.close();
    queue.close();
  }

  function startWorker(): TaskPollingAcquirer {
    return new TaskPollingAcquirer({
      trackerType: "trello",
      query: "is:open",
      intervalSeconds: 60,
      detector: createTrelloChangeDetector(
        async (since) => (since === newestAction ? [] : [{ id: newestAction }]),
        { now: () => now },
      ),
      workerState,
      queue,
      searchTasks: async () => {
        searches++;
        if (searchFails) throw new Error("search unavailable");
        return { tasks: listed };
      },
      executeTask: async (key) => {
        executed.push(key);
        return true;
      },
      now: () => now,
    });
  }

  async function tickAfter(acquirer: TaskPollingAcquirer, ms: number): Promise<void> {
    now += ms;
    await acquirer.tick();
  }

  const cursor = () => workerState.getCursor("trello")?.cursorValue;
  const card = { key: "CARD-1", updated: "a" };

  test("runs a card that appears ticks after its action once, then ends the window", async () => {
    const acquirer = startWorker();
    await tickAfter(acquirer, 0);
    await tickAfter(acquirer, 60_000);
    expect(executed).toEqual([]);

    listed = [card];
    for (let i = 0; i < 30; i++) await tickAfter(acquirer, 60_000);
    expect(executed).toEqual(["CARD-1"]);
    expect(cursor()).toBe(newestAction);

    const before = searches;
    for (let i = 0; i < 10; i++) await tickAfter(acquirer, 60_000);
    expect(searches).toBe(before);
    // Modest: far fewer searches than the ticks inside the window.
    expect(before).toBeLessThan(10);
  });

  test("a restart inside the window still finds the card", async () => {
    await tickAfter(startWorker(), 0);
    close();
    open();
    listed = [card];
    const restarted = startWorker();
    await tickAfter(restarted, 60_000);
    await tickAfter(restarted, 60_000);
    expect(executed).toEqual(["CARD-1"]);
  });

  test("a failed first search keeps the change for a full window", async () => {
    const acquirer = startWorker();
    searchFails = true;
    await tickAfter(acquirer, 0);
    await tickAfter(acquirer, DELTA_LOOKBACK_MS);
    expect(cursor()).toBe("action-0");

    searchFails = false;
    await tickAfter(acquirer, 1000);
    expect(JSON.parse(cursor()!)).toMatchObject({ openedAt: now });
  });

  test("a failed search inside the window stays owed past its end", async () => {
    const acquirer = startWorker();
    await tickAfter(acquirer, 0);
    const saved = cursor();

    searchFails = true;
    await tickAfter(acquirer, 60_000);
    await tickAfter(acquirer, DELTA_LOOKBACK_MS);
    expect(searches).toBe(3);
    expect(cursor()).toBe(saved);

    searchFails = false;
    listed = [card];
    await tickAfter(acquirer, 60_000);
    expect(executed).toEqual(["CARD-1"]);
    expect(cursor()).toBe(newestAction);
  });
});
