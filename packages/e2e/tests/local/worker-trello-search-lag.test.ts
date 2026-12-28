/**
 * A card that Trello search lists late still runs, exactly once, fully offline.
 *
 * The board actions feed reports a new card once. Here `GET /1/search` does not
 * list that card yet, so the built `devintern worker` must keep searching
 * without another board action, through a restart, and stop once its rescan
 * window has ended.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  countOccurrences,
  redactSecrets,
  releaseAll,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { closeTrelloRescanWindow, trelloCursorActionId } from "../../helpers/trello-cursor";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeTrelloTracker } from "../../providers/fake-trello";

const SOURCE = "trello";
const TICKS = 3;

test.skipIf(!existsSync(cliPath))(
  "worker finds a card that search lists after its board action, across a restart, and runs it once",
  async () => {
    const marker = randomToken("E2ETRELLOLAG");
    const tracker = new FakeTrelloTracker();
    const secrets = Object.entries(tracker.environment())
      .filter(([name]) => name === "TRELLO_API_KEY" || name === "TRELLO_API_TOKEN")
      .map(([, value]) => value);
    let worker: WorkerFixture | undefined;
    let failure: unknown;
    try {
      const w = new WorkerFixture({
        tracker: "trello",
        rootPrefix: "devintern-e2e-worker-trello-lag-",
        workspaceTomlExtra: [
          `task_query = ${JSON.stringify(`is:open ${marker}`)}`,
          "poll_interval = 1",
        ].join("\n"),
        env: tracker.environment(),
      });
      worker = w;
      await w.prepare();

      let earlierLogs = "";
      const detail = () =>
        redactSecrets(
          [
            `feed requests: ${JSON.stringify(tracker.boardActionRequests.slice(-12))}`,
            `searches: ${tracker.searchCount}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `cursor: ${w.pollCursor(SOURCE)}`,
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

      w.start();
      await w.waitForReady();
      await ticks();

      tracker.searchIndex.stall();
      const card = await tracker.createTicket({
        title: "Expand the greeting",
        body: `Change the greeting to Hello, world! and run bun test.\n\n${marker}`,
      });
      const action = tracker.newestActionId();
      // The worker moves past the action although search did not list the card.
      await w.waitFor(
        "the cursor to consume the card's action",
        () => (trelloCursorActionId(w.pollCursor(SOURCE)) === action ? true : undefined),
        20_000,
      );
      const searches = tracker.searchCount;
      await w.waitFor(
        "two more searches",
        () => (tracker.searchCount >= searches + 2 ? true : undefined),
        30_000,
      );
      expect(w.runRecords(), detail()).toEqual([]);

      await w.stop();
      earlierLogs = w.logs;
      tracker.searchIndex.catchUp();
      w.start();
      await w.waitForReady();
      await w.waitForOutput(
        new RegExp(`\\[poll:trello\\] ${card.key} completed`),
        90_000,
        `${card.key} to complete`,
      );
      expect(tracker.newestActionId(), detail()).toBe(action);

      // The window ends, and the board goes back to feed requests only.
      await closeTrelloRescanWindow(w, action);
      await ticks();
      const settled = tracker.searchCount;
      await ticks();
      expect(tracker.searchCount, detail()).toBe(settled);
      expect(
        w.runRecords(card.key).map((run) => run.status),
        detail(),
      ).toEqual(["succeeded"]);
      expect(countOccurrences(earlierLogs + w.logs, `picking up ${card.key}`), detail()).toBe(1);
      expect(w.agentInvocations(), detail()).toHaveLength(1);
      expect(tracker.unexpectedRequests, detail()).toEqual([]);
    } catch (error) {
      if (error instanceof Error) error.message = redactSecrets(error.message, secrets);
      failure = error;
    } finally {
      failure = await releaseAll(
        [
          ["worker fixture", () => worker?.dispose()],
          ["fake Trello server", () => tracker.cleanup()],
        ],
        failure,
        secrets,
      );
    }
    if (failure) throw failure;
  },
  300_000,
);
