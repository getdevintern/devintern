/**
 * A failed Trello poll never loses a card, fully offline.
 *
 * A Trello poll tick reads `GET /1/boards/:id/actions?since=<last action id>`
 * and, when that feed is not empty, runs the task query through
 * `GET /1/search`. An action is reported once, so a cursor that moved past a
 * failed tick would skip the card for good. After new actions the search is
 * repeated for a while (`worker-trello-search-lag.test.ts`); these tests close
 * that window before an outage and after recovery.
 *
 * The built `devintern worker` handles one card, then one of the two requests
 * starts failing while a second card is created. The worker must stay up, log
 * each failed tick, repeat the old `since` and start nothing. After recovery
 * the second card must run exactly once although nobody touches the board again.
 *
 * `DEVINTERN_FETCH_MAX_RETRIES=0` makes every injected failure fail its tick.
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
import { closeTrelloRescanWindow } from "../../helpers/trello-cursor";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeTrelloTracker } from "../../providers/fake-trello";

const SOURCE = "trello";
const TICK_FAILED = "[poll:trello] polling tick failed:";
const TICKS = 3;

interface Outage {
  tracker: FakeTrelloTracker;
  /** Create the second ready card, the last board action of the test. */
  createCard: () => Promise<void>;
  /** Wait until {@link TICKS} more ticks were logged as failed with `status`. */
  waitForFailedTicks: (status: number) => Promise<void>;
  /** The worker is up, holds its cursor, and ran only the first card. */
  assertHeld: () => void;
  /** Restart the worker; its log starts over with the new process. */
  restart: () => Promise<void>;
  detail: () => string;
}

/**
 * Let a worker handle one card, run `outage`, recover both endpoints, then
 * prove the card from {@link Outage.createCard} ran exactly once.
 */
async function pollThroughOutage(outage: (scenario: Outage) => Promise<void>): Promise<void> {
  // `/+=` make the URL-encoded form differ from the raw one.
  const apiKey = randomToken("E2ETRELLOKEY/+=");
  const apiToken = randomToken("E2ETRELLOTOKEN/+=");
  const secrets = [apiKey, apiToken];
  const marker = randomToken("E2ETRELLOOUTAGE");
  const body = `Change the greeting to Hello, world! and run bun test.\n\n${marker}`;
  const tracker = new FakeTrelloTracker({ apiKey, apiToken });
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    // The default task args include `--skip-comments`, so the worker neither
    // comments on nor moves a card: the fixture's cards are the only board
    // actions, and a handled card keeps matching the query.
    const w = new WorkerFixture({
      tracker: "trello",
      rootPrefix: "devintern-e2e-worker-trello-errors-",
      workspaceTomlExtra: [
        `task_query = ${JSON.stringify(`is:open ${marker}`)}`,
        "poll_interval = 1",
      ].join("\n"),
      env: {
        ...tracker.environment(),
        ...proxyEnvironment(proxy.url),
        DEVINTERN_FETCH_MAX_RETRIES: "0",
      },
    });
    worker = w;
    await w.prepare();

    let earlierLogs = "";
    const detail = () =>
      redactSecrets(
        [
          `feed requests: ${JSON.stringify(tracker.boardActionRequests.slice(-12))}`,
          `board actions: ${JSON.stringify(tracker.boardActions())}`,
          `searches: ${tracker.searchCount}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          `cursor: ${w.pollCursor(SOURCE)}`,
          `unexpected: ${JSON.stringify(tracker.unexpectedRequests)}`,
          w.tail(),
        ].join("\n"),
        secrets,
      );
    const ticks = () =>
      waitForPollTicks(
        w,
        () => tracker.boardActionRequests,
        () => true,
        TICKS,
      );
    // The run settled and the cursor caught up with the newest board action.
    const handled = async (key: string) => {
      await w.waitForOutput(
        new RegExp(`\\[poll:trello\\] ${key} completed`),
        90_000,
        `${key} to complete`,
      );
      await closeTrelloRescanWindow(w, tracker.newestActionId());
    };
    const failedTicks = (status: number) =>
      countOccurrences(w.logs, `${TICK_FAILED} Trello API error (${status})`);

    // Positive control: a healthy poll runs the first card once.
    const first = await tracker.createTicket({ title: "Expand the greeting", body });
    w.start();
    await w.waitForReady();
    await handled(first.key);
    await ticks();
    expect(w.logs, detail()).not.toContain(TICK_FAILED);
    expect(w.agentInvocations(), detail()).toHaveLength(1);

    const cursor = tracker.newestActionId()!;
    const outageStart = tracker.boardActionRequests.length;
    let secondKey = "";
    await outage({
      tracker,
      createCard: async () => {
        secondKey = (await tracker.createTicket({ title: "Shorten the greeting", body })).key;
      },
      waitForFailedTicks: async (status) => {
        const target = failedTicks(status) + TICKS;
        await w.waitFor(
          `${TICKS} more ticks failed with ${status}`,
          () => (failedTicks(status) >= target ? true : undefined),
          60_000,
        );
      },
      assertHeld: () => {
        expect(w.running, detail()).toBe(true);
        expect(w.pollCursor(SOURCE), detail()).toBe(cursor);
        expect(
          w.runRecords().map((run) => run.task_key),
          detail(),
        ).toEqual([first.key]);
        expect(w.agentInvocations(), detail()).toHaveLength(1);
      },
      restart: async () => {
        await w.stop();
        earlierLogs += w.logs;
        w.start();
        await w.waitForReady();
      },
      detail,
    });

    // Recovery, without another board action.
    const lastAction = tracker.newestActionId();
    const recoveryStart = tracker.boardActionRequests.length;
    tracker.pollFailures.set("feed", undefined);
    tracker.pollFailures.set("search", undefined);
    await handled(secondKey);
    const searches = tracker.searchCount;
    await ticks();
    expect(tracker.newestActionId(), detail()).toBe(lastAction);
    // Every request of the outage, and the first one after it, asked from the
    // same saved action.
    const asked = tracker.boardActionRequests.slice(outageStart, recoveryStart + 1);
    expect(new Set(asked.map((request) => request.since)), detail()).toEqual(new Set([cursor]));
    // Caught up: the feed is empty again, so later ticks do not search.
    expect(tracker.boardActionRequests.at(-1)?.since, detail()).toBe(lastAction ?? null);
    expect(tracker.searchCount, detail()).toBe(searches);
    const logs = earlierLogs + w.logs;
    for (const key of [first.key, secondKey]) {
      expect(
        w.runRecords(key).map((run) => run.status),
        detail(),
      ).toEqual(["succeeded"]);
      expect(countOccurrences(logs, `picking up ${key}`), detail()).toBe(1);
    }
    expect(w.agentInvocations(), detail()).toHaveLength(2);
    expect(w.running, detail()).toBe(true);

    expect(tracker.unexpectedRequests, detail()).toEqual([]);
    expect(
      tracker.requests.every((request) => request.credentialsMatched),
      detail(),
    ).toBe(true);
    expect(proxy.requests(), detail()).toEqual([]);
    // The output of a process stopped by a restart is passed as an extra text.
    expect(tokenResidue(w, secrets, [earlierLogs]), "credential residue").toEqual([]);
  } catch (error) {
    // A `waitFor` timeout carries the raw log tail.
    if (error instanceof Error) error.message = redactSecrets(error.message, secrets);
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake Trello server", () => tracker.cleanup()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      secrets,
    );
  }
  if (failure) throw failure;
}

test.skipIf(!existsSync(cliPath))(
  "worker keeps a new Trello card through a failing card search and a restart, then runs it once",
  () =>
    pollThroughOutage(async (scenario) => {
      const { tracker, waitForFailedTicks, assertHeld, detail } = scenario;
      tracker.pollFailures.set("search", 503);
      const searches = tracker.searchCount;
      await scenario.createCard();
      await waitForFailedTicks(503);
      assertHeld();
      // The feed reported the card on every tick, so each one searched again.
      expect(tracker.searchCount - searches, detail()).toBeGreaterThanOrEqual(TICKS);

      await scenario.restart();
      await waitForFailedTicks(503);
      assertHeld();
    }),
  300_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker keeps its Trello cursor while the board actions feed answers 500, 429 and 401",
  () =>
    pollThroughOutage(async (scenario) => {
      const { tracker, waitForFailedTicks, assertHeld, detail } = scenario;
      const searches = tracker.searchCount;
      for (const status of [500, 429, 401]) {
        tracker.pollFailures.set("feed", status);
        if (status === 500) await scenario.createCard();
        await waitForFailedTicks(status);
        assertHeld();
      }
      // A failed feed says nothing about the board, so nothing was searched.
      expect(tracker.searchCount, detail()).toBe(searches);
    }),
  300_000,
);
