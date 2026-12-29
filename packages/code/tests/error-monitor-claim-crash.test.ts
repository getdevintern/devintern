import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ErrorMonitorAcquirer } from "../src/lib/acquirers/error-monitor";
import type { ErrorMonitorIssue } from "../src/lib/acquirers/error-monitor";
import { WebhookQueue } from "../src/lib/state/webhook-queue";

const HOUR = 60 * 60 * 1000;
const ISSUE: ErrorMonitorIssue = {
  externalId: "issue:1",
  displayId: "APP-1",
  title: "boom",
  occurrenceCount: 12,
};

let dir: string;
let queues: WebhookQueue[];
let spies: { mockRestore(): void }[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "error-monitor-claim-crash-"));
  queues = [];
  spies = [spyOn(console, "log").mockImplementation(() => {})];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  for (const queue of queues) queue.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One worker process: its own connection to the shared queue database. */
function worker(options: {
  runs: (number | undefined)[];
  regressedAt?: () => number | null;
  details?: () => string | Promise<string>;
}) {
  const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
  queues.push(queue);
  const reads = { count: 0 };
  const acquirer = new ErrorMonitorAcquirer<ErrorMonitorIssue>({
    sourceId: "test",
    intervalSeconds: 60,
    queue,
    provider: {
      providerName: "datadog",
      fetchIssues: async () => [ISSUE],
      validateIssue: () => ({ valid: true }),
      buildTaskMarkdown: () => {
        reads.count++;
        return options.details?.() ?? "task";
      },
      regressedAt: async () => options.regressedAt?.() ?? null,
    },
    executeTask: async (_issue, _markdown, _onOutcome, regressedAt) => {
      options.runs.push(regressedAt);
      return true;
    },
  });
  return { acquirer, reads };
}

/** A details read that stays pending until released. */
function pendingRead() {
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<string>();
  return {
    started: started.promise,
    release: () => result.resolve("task"),
    details: () => {
      started.resolve();
      return result.promise;
    },
  };
}

test("a worker that dies reading details picks the issue up after restart", async () => {
  const runs: (number | undefined)[] = [];
  const read = pendingRead();
  void worker({ runs, details: read.details }).acquirer.tick();
  await read.started;

  const restarted = worker({ runs });
  await restarted.acquirer.tick();
  await restarted.acquirer.tick();

  expect(runs).toEqual([undefined]);
  expect(restarted.reads.count).toBe(1);
});

test("a worker that dies reading a regression's details picks it up after restart", async () => {
  const runs: (number | undefined)[] = [];
  await worker({ runs }).acquirer.tick();
  const regressedAt = Date.now() + HOUR;

  const read = pendingRead();
  void worker({ runs, regressedAt: () => regressedAt, details: read.details }).acquirer.tick();
  await read.started;

  const restarted = worker({ runs, regressedAt: () => regressedAt });
  await restarted.acquirer.tick();
  await restarted.acquirer.tick();

  expect(runs).toEqual([undefined, regressedAt]);
  expect(restarted.reads.count).toBe(1);
});

test("competing workers that both read the details dispatch once", async () => {
  const runs: (number | undefined)[] = [];
  const read = pendingRead();
  const slow = worker({ runs, details: read.details });
  const tick = slow.acquirer.tick();
  await read.started;
  await worker({ runs }).acquirer.tick();
  read.release();
  await tick;

  expect(runs).toEqual([undefined]);
});

test.each([
  ["the same regression", 0],
  ["different regression times", 1000],
])("competing workers dispatch %s once", async (_name, later) => {
  const runs: (number | undefined)[] = [];
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  spies.push(clock);
  await worker({ runs }).acquirer.tick();
  clock.mockReturnValue(start + 2 * HOUR);

  const read = pendingRead();
  const slow = worker({ runs, regressedAt: () => start + HOUR, details: read.details });
  const tick = slow.acquirer.tick();
  await read.started;
  await worker({ runs, regressedAt: () => start + HOUR + later }).acquirer.tick();
  read.release();
  await tick;

  expect(runs).toEqual([undefined, start + HOUR + later]);
});

test("a regression during the details read is run on a later poll", async () => {
  const runs: (number | undefined)[] = [];
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  spies.push(clock);
  let regressedAt: number | null = null;
  const { acquirer } = worker({
    runs,
    regressedAt: () => regressedAt,
    details: () => {
      // The issue regresses after the first read has started.
      if (regressedAt === null) {
        regressedAt = start + HOUR;
        clock.mockReturnValue(start + 2 * HOUR);
      }
      return "task";
    },
  });

  await acquirer.tick();
  await acquirer.tick();

  expect(runs).toEqual([undefined, start + HOUR]);
});
