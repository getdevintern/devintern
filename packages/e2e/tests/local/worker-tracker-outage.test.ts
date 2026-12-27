/**
 * A tracker outage while the worker polls, fully offline.
 *
 * A real `devintern worker` polls the fake Jira and handles one ticket. The
 * search then answers 503 and later 401 while a second ticket is created, and
 * the worker is restarted in the middle of it. The worker stays up, logs each
 * failed tick, leaves the poll cursor where it was and starts nothing. Once
 * the search answers again, the new ticket runs exactly once and the first one
 * does not run again.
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
import { randomToken } from "../../helpers/worker-doctor";
import { FakeJiraTracker } from "../../providers/fake-jira";

const SOURCE = "jira";
const DETECTOR_JQL = /^updated >= "-\d+m"$/;
const TICK_FAILED = "[poll:jira] polling tick failed:";
const TICKS = 3;

test.skipIf(!existsSync(cliPath))(
  "worker survives a tracker search outage and runs the ticket created during it exactly once",
  async () => {
    const token = randomToken("E2EJIRA");
    const marker = randomToken("E2EOUTAGE");
    const query = `text ~ "${marker}"`;
    const body = `Change the greeting to Hello, world! and run bun test.\n\n${marker}`;
    const tracker = new FakeJiraTracker({ wallClock: true, apiToken: token });
    // Also the Basic credential form the client sends.
    const basic = Buffer.from(`${tracker.environment().JIRA_EMAIL}:${token}`).toString("base64");
    const secrets = [token, basic];
    let proxy: RecordingProxy | undefined;
    let worker: WorkerFixture | undefined;
    let failure: unknown;
    try {
      proxy = await startRecordingProxy();
      const w = new WorkerFixture({
        tracker: "jira",
        rootPrefix: "devintern-e2e-tracker-outage-",
        workerTaskArgs: "--create-pr --skip-clarity-check",
        workspaceTomlExtra: [`task_query = ${JSON.stringify(query)}`, "poll_interval = 1"].join(
          "\n",
        ),
        env: {
          ...tracker.environment(),
          // Fail a tick on the first refused request.
          DEVINTERN_FETCH_MAX_RETRIES: "0",
          ...proxyEnvironment(proxy.url),
        },
      });
      worker = w;
      await w.prepare();

      const detail = () =>
        redactSecrets(
          [
            `searches: ${JSON.stringify(tracker.searches.slice(-12))}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `cursor: ${w.pollCursor(SOURCE)}`,
            `unexpected: ${JSON.stringify(tracker.unexpectedRequests)}`,
            w.tail(),
          ].join("\n"),
          secrets,
        );
      // The change detector searches once per tick.
      const ticks = () =>
        waitForPollTicks(
          w,
          () => tracker.searches,
          (jql) => DETECTOR_JQL.test(jql),
          TICKS,
        );
      const completed = (key: string) =>
        w.waitForOutput(
          new RegExp(`\\[poll:jira\\] ${key} completed`),
          90_000,
          `${key} to complete`,
        );
      const failedTicks = (status: number) =>
        w.logs
          .split("\n")
          .filter((line) => line.includes(TICK_FAILED) && line.includes(String(status))).length;
      const waitForFailedTicks = (status: number) => {
        const target = failedTicks(status) + TICKS;
        return w.waitFor(
          `${TICKS} more ticks failed with ${status}`,
          () => (failedTicks(status) >= target ? true : undefined),
          60_000,
        );
      };

      // Positive control: the worker handles a ticket.
      const first = await tracker.createTicket({ title: "Expand the greeting", body });
      w.start();
      await w.waitForReady();
      await completed(first.key);
      await ticks();
      expect(w.logs, detail()).not.toContain(TICK_FAILED);
      expect(w.agentInvocations(), detail()).toHaveLength(1);

      // Outage: the tracker is down, and a ticket is created meanwhile.
      tracker.failSearches(503);
      await waitForFailedTicks(503);
      const cursor = w.pollCursor(SOURCE);
      expect(Number(cursor), detail()).toBeGreaterThan(0);
      const second = await tracker.createTicket({ title: "Shorten the greeting", body });
      const untouched = async () => {
        expect(w.running, detail()).toBe(true);
        expect(w.pollCursor(SOURCE), detail()).toBe(cursor);
        expect(w.runRecords(), detail()).toHaveLength(1);
        expect(w.agentInvocations(), detail()).toHaveLength(1);
        expect(await tracker.getStatus(second.key), detail()).toBe(tracker.statuses.todo);
        expect(await tracker.listComments(second.key), detail()).toEqual([]);
      };
      await waitForFailedTicks(503);
      await untouched();

      // Then the token is refused.
      tracker.failSearches(401);
      await waitForFailedTicks(401);
      await untouched();

      // A restart during the outage resumes from the same cursor.
      await w.stop();
      // `w.logs` starts over with the new process.
      const logsBeforeRestart = w.logs;
      w.start();
      await w.waitForReady();
      await waitForFailedTicks(401);
      await untouched();

      // Recovery.
      tracker.failSearches(undefined);
      await completed(second.key);
      await ticks();
      expect(Number(w.pollCursor(SOURCE)), detail()).toBeGreaterThan(Number(cursor));
      expect(w.logs, detail()).toContain(
        `skipping ${first.key} (already actioned; no change since the PR)`,
      );
      for (const key of [first.key, second.key]) {
        expect(
          w.runRecords(key).map((run) => run.status),
          detail(),
        ).toEqual(["succeeded"]);
        expect(countOccurrences(logsBeforeRestart + w.logs, `picking up ${key}`), detail()).toBe(1);
      }
      expect(w.agentInvocations(), detail()).toHaveLength(2);
      expect(w.running, detail()).toBe(true);

      expect(tracker.unexpectedRequests, detail()).toEqual([]);
      expect(tracker.unauthorizedRequests, detail()).toEqual([]);
      expect(proxy.requests(), detail()).toEqual([]);
      const posted = [
        ...(await tracker.listComments(first.key)),
        ...(await tracker.listComments(second.key)),
      ].map((comment) => comment.body);
      expect(tokenResidue(w, secrets, posted), "credential residue").toEqual([]);
    } catch (error) {
      failure = error;
    } finally {
      failure = await releaseAll(
        [
          ["worker fixture", () => worker?.dispose()],
          ["fake Jira server", () => tracker.cleanup()],
          ["recording proxy", () => proxy?.close()],
        ],
        failure,
        secrets,
      );
    }
    if (failure) throw failure;
  },
  300_000,
);
