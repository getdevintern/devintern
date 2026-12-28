/**
 * A failed Asana poll never loses a task or its sync token, fully offline.
 *
 * Asana's Events API hands out a new sync token with every answer and never
 * sends the events before it again. The stored cursor must therefore stay put
 * whenever the worker could not read the changed tasks: the project task
 * listing fails after `GET /events` answered, or `GET /events` itself fails.
 *
 * The Asana client does not retry today; `DEVINTERN_FETCH_MAX_RETRIES=0` keeps
 * every failure a single request if it starts to. A refusing recording proxy
 * proves only the loopback fake was contacted.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  countOccurrences,
  redactSecrets,
  releaseAll,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeAsanaTracker } from "../../providers/fake-asana";
import type { FakeAsanaFailure } from "../../providers/fake-asana-failures";

const SOURCE = "asana";
const FAILURE_LOG = "[poll:asana] polling tick failed: Asana API error";
const BODY = "# Expand the greeting\n\nChange the greeting to Hello, world!\n";

interface Scenario {
  tracker: FakeAsanaTracker;
  worker: WorkerFixture;
  /** The task run by the healthy first poll; it keeps matching the query. */
  handled: string;
  /** Create a second ready task, which appends an event. */
  createReadyTask: () => Promise<string>;
  /** Fail on a leaked token or an unexpected request. Logs reset on restart. */
  assertHygiene: () => void;
  detail: (label: string) => string;
}

/** Start a polling worker, let it handle one task, then run `body`. */
async function withScenario(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const token = `2/${crypto.randomUUID()}:+=`;
  const selector = `E2EASANAERR${crypto.randomUUID().replace(/-/g, "").toUpperCase()}`;
  let tracker: FakeAsanaTracker | undefined;
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    const asana = new FakeAsanaTracker({ apiToken: token });
    tracker = asana;
    const refusing = await startRecordingProxy();
    proxy = refusing;
    // Default task args include `--skip-comments`, so a finished task keeps
    // matching the query: only the worker's own memory stops a re-run.
    const daemon = new WorkerFixture({
      tracker: "asana",
      rootPrefix: "devintern-e2e-worker-asana-errors-",
      env: {
        ...asana.environment(),
        ...proxyEnvironment(refusing.url),
        DEVINTERN_FETCH_MAX_RETRIES: "0",
      },
      workspaceTomlExtra: [
        `task_query = ${JSON.stringify(`section:"To Do" ${selector}`)}`,
        "poll_interval = 1",
      ].join("\n"),
    });
    worker = daemon;
    const createTask = async (title: string) =>
      (await asana.createTicket({ title: `${title} ${selector}`, body: BODY })).key;
    const detail = (label: string) =>
      redactSecrets(
        [
          label,
          `sync requests: ${JSON.stringify(asana.syncRequests.slice(-12))}`,
          `listings: ${asana.projectTaskListings.length}, failed: ${asana.failures.served.projectTasks}`,
          `runs: ${JSON.stringify(daemon.runRecords())}`,
          `unexpected: ${JSON.stringify(asana.unexpectedRequests)}`,
          daemon.tail(),
        ].join("\n"),
        [token],
      );

    const handled = await createTask("Handled before the failure");
    await daemon.prepare();
    daemon.start();
    await daemon.waitForReady();
    await waitForSettledRun(daemon, handled);
    await waitForPollTicks(
      daemon,
      () => asana.syncRequests,
      (request) => request.status === 200,
      2,
    );
    expect(daemon.logs, detail("control")).not.toContain("polling tick failed");

    await body({
      tracker: asana,
      worker: daemon,
      handled,
      createReadyTask: () => createTask("Becomes ready during the failure"),
      assertHygiene: () => {
        expect(tokenResidue(daemon, [token], []), "files or output holding the token").toEqual([]);
        expect(asana.unauthorizedRequests, detail("hygiene")).toBe(0);
        expect(asana.unexpectedRequests, detail("hygiene")).toEqual([]);
        expect(refusing.requests(), detail("hygiene")).toEqual([]);
      },
      detail,
    });
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake Asana server", () => tracker?.cleanup()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      [token],
    );
  }
  if (failure) throw failure;
}

async function waitForSettledRun(worker: WorkerFixture, key: string) {
  const run = await worker.waitFor(
    `the run for ${key} to settle`,
    () => worker.runRecords(key).find((record) => record.status !== "in_progress"),
    60_000,
  );
  expect(run.status).toBe("succeeded");
}

/** Nothing has run since the healthy first poll, and the worker is still up. */
function expectNothingStarted(s: Scenario, key: string, label: string): void {
  expect(s.worker.running, s.detail(label)).toBe(true);
  expect(s.worker.runRecords(key), s.detail(label)).toEqual([]);
  expect(s.worker.runRecords(), s.detail(label)).toHaveLength(1);
  expect(s.worker.agentInvocations(), s.detail(label)).toHaveLength(1);
}

/**
 * After the fault is lifted: the first healthy poll presents the kept token,
 * the waiting task runs once, and neither task runs again on later polls.
 */
async function expectRecovery(
  s: Scenario,
  key: string,
  cursor: string,
  recoveryStart: number,
): Promise<void> {
  await waitForSettledRun(s.worker, key);
  await waitForPollTicks(
    s.worker,
    () => s.tracker.syncRequests,
    (request) => request.status === 200 && request.eventCount === 0,
    3,
  );
  const report = s.detail("after recovery");
  const recovered = s.tracker.syncRequests[recoveryStart];
  expect(recovered?.received, report).toBe(cursor);
  expect(recovered?.status, report).toBe(200);
  expect(recovered?.eventCount, report).toBeGreaterThan(0);
  expect(s.worker.pollCursor(SOURCE), report).not.toBe(cursor);
  expect(s.worker.runRecords(key), report).toHaveLength(1);
  expect(s.worker.runRecords(s.handled), report).toHaveLength(1);
  expect(s.worker.agentInvocations(), report).toHaveLength(2);
  expect(s.worker.running, report).toBe(true);
}

for (const restart of [false, true]) {
  test.skipIf(!existsSync(cliPath))(
    `worker Asana polling keeps the sync token while the task listing fails${restart ? ", across a restart" : ""}`,
    async () => {
      await withScenario(async (s) => {
        const { tracker, worker } = s;
        const failedPolls = (ticks: number) =>
          waitForPollTicks(
            worker,
            () => tracker.failures.served.projectTasks,
            () => true,
            ticks,
          );

        tracker.failures.set("projectTasks", { status: 503 });
        const outageStart = tracker.syncRequests.length;
        const key = await s.createReadyTask();
        await failedPolls(3);

        // The first page carrying the event answered 200 with a new token.
        const firstPage = tracker.syncRequests
          .slice(outageStart)
          .findIndex((request) => request.eventCount > 0);
        const failedStart = outageStart + firstPage;
        const cursor = tracker.syncRequests[failedStart]?.received ?? "";
        const expectCursorKept = (label: string) => {
          const report = s.detail(label);
          expect(firstPage, report).toBeGreaterThanOrEqual(0);
          expect(cursor, report).not.toBe("");
          const polls = tracker.syncRequests.slice(failedStart);
          expect(polls.length, report).toBeGreaterThanOrEqual(3);
          for (const poll of polls) {
            expect(poll, report).toMatchObject({ received: cursor, status: 200 });
            expect(poll.issued, report).not.toBe(cursor);
            expect(poll.eventCount, report).toBeGreaterThan(0);
          }
          expect(worker.pollCursor(SOURCE), report).toBe(cursor);
          expect(worker.logs, report).toContain(`${FAILURE_LOG} (503): `);
        };
        expectCursorKept("during the outage");
        expectNothingStarted(s, key, "during the outage");

        if (restart) {
          s.assertHygiene();
          await worker.stop();
          worker.start();
          await worker.waitForReady();
          await failedPolls(3);
          expectCursorKept("after the restart");
          expectNothingStarted(s, key, "after the restart");
        }

        const recoveryStart = tracker.syncRequests.length;
        tracker.failures.set("projectTasks", null);
        await expectRecovery(s, key, cursor, recoveryStart);
        s.assertHygiene();
      });
    },
    150_000,
  );
}

test.skipIf(!existsSync(cliPath))(
  "worker Asana polling survives failing Events API answers and keeps its sync token",
  async () => {
    await withScenario(async (s) => {
      const { tracker, worker } = s;
      const failures: FakeAsanaFailure[] = [
        { status: 500 },
        { status: 429, retryAfter: 1 },
        { status: 401 },
      ];
      const listings = tracker.projectTaskListings.length;
      let cursor = "";
      let key = "";
      for (const failure of failures) {
        const label = `during the ${failure.status}`;
        const phaseStart = tracker.syncRequests.length;
        tracker.failures.set("events", failure);
        const failedPolls = (ticks: number) =>
          waitForPollTicks(
            worker,
            () => tracker.syncRequests,
            (request) => request.status === failure.status,
            ticks,
          );
        await failedPolls(1);
        // The first failure presents the last token a healthy answer issued.
        if (!key) {
          cursor = tracker.syncRequests[phaseStart]?.received ?? "";
          expect(cursor, s.detail(label)).toBe(tracker.syncRequests[phaseStart - 1]?.issued ?? "");
          key = await s.createReadyTask();
        }
        await failedPolls(3);

        const report = s.detail(label);
        for (const poll of tracker.syncRequests.slice(phaseStart)) {
          expect(poll, report).toMatchObject({ received: cursor, status: failure.status });
        }
        expect(worker.pollCursor(SOURCE), report).toBe(cursor);
        expect(
          countOccurrences(worker.logs, `${FAILURE_LOG} (${failure.status}): `),
          report,
        ).toBeGreaterThanOrEqual(3);
        expect(tracker.projectTaskListings.length, report).toBe(listings);
        expectNothingStarted(s, key, label);
      }

      const recoveryStart = tracker.syncRequests.length;
      tracker.failures.set("events", null);
      await expectRecovery(s, key, cursor, recoveryStart);
      s.assertHygiene();
    });
  },
  150_000,
);
