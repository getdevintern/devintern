/**
 * A failed Linear poll never loses a change, fully offline.
 *
 * The built `devintern worker` polls the in-process Linear fake while its issue
 * search fails the ways Linear fails: an empty 403 (a proxy or firewall), HTTP
 * 200 with GraphQL `errors`, and the `RATELIMITED` error code. An issue becomes
 * ready during the failure and must run exactly once after recovery.
 *
 * The 15-minute delta lookback would hide a wrongly advanced cursor here, so
 * the persisted cursor and every delta bound are asserted to stay frozen.
 *
 * `DEVINTERN_FETCH_MAX_RETRIES=0` makes the 429 fail on the first answer.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { redactSecrets, waitForPollTicks } from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeLinearTracker } from "../../providers/fake-linear";
import type { FakeLinearSearchFailure } from "../../providers/fake-linear-search-failure";

/** `DELTA_LOOKBACK_MS` in change-detector.ts. */
const DELTA_LOOKBACK_MS = 15 * 60_000;
const BACKLOG = "Backlog";
const FAILURE_LOG = "[poll:linear] polling tick failed: ";

interface FailureCase {
  name: string;
  failure: FakeLinearSearchFailure;
  /** Fail only the task query, after the delta query has already answered. */
  taskQueryOnly?: boolean;
  /** What the worker log must say after {@link FAILURE_LOG}. */
  logged: (trackerHost: string) => string[];
}

const CASES: FailureCase[] = [
  {
    name: "an empty 403",
    failure: "empty-403",
    logged: (host) => [
      "Linear API error (403): empty response body, so a proxy or firewall probably blocked",
      `Allow ${host} in your network settings and check HTTPS_PROXY`,
    ],
  },
  {
    name: "a 200 with GraphQL errors and no data",
    failure: "graphql-errors",
    logged: () => ["Linear GraphQL error: fake Linear search resolver unavailable"],
  },
  {
    name: "a RATELIMITED 429",
    failure: "rate-limited",
    logged: () => ["Linear API error (429): ", '"code":"RATELIMITED"'],
  },
  {
    name: "a RATELIMITED task query after a successful delta query",
    failure: "rate-limited",
    taskQueryOnly: true,
    logged: () => ["Linear API error (429): ", '"code":"RATELIMITED"'],
  },
];

/** `updatedAt.gt` of the change detector's delta filter; undefined for the task query. */
function deltaBound(filter: unknown): string | undefined {
  return (filter as { updatedAt?: { gt?: string } } | null)?.updatedAt?.gt;
}

for (const scenario of CASES) {
  test.skipIf(!existsSync(cliPath))(
    `worker Linear polling keeps the change through ${scenario.name}`,
    async () => {
      const apiKey = `lin_api_${crypto.randomUUID()}/+=`;
      let tracker: FakeLinearTracker | undefined;
      let proxy: RecordingProxy | undefined;
      let worker: WorkerFixture | undefined;
      let failure: unknown;
      try {
        const linear = new FakeLinearTracker({ clock: "wall", extraStates: [BACKLOG], apiKey });
        tracker = linear;
        proxy = await startRecordingProxy();
        const readyQuery = {
          team: { key: { eq: linear.projectKey() } },
          state: { name: { eq: linear.statuses.todo } },
        };
        // Default task args include `--skip-comments`, so a finished issue keeps
        // matching the task query: only the worker's own memory stops a re-run.
        const daemon = new WorkerFixture({
          tracker: "linear",
          rootPrefix: "devintern-e2e-worker-linear-errors-",
          env: {
            ...linear.environment(),
            ...proxyEnvironment(proxy.url),
            DEVINTERN_FETCH_MAX_RETRIES: "0",
          },
          workspaceTomlExtra: [
            `task_query = ${JSON.stringify(JSON.stringify(readyQuery))}`,
            "poll_interval = 1",
          ].join("\n"),
        });
        worker = daemon;
        const detail = (label: string) =>
          redactSecrets(
            [
              label,
              `searches: ${JSON.stringify(linear.searchRequests.slice(-12))}`,
              `runs: ${JSON.stringify(daemon.runRecords())}`,
              daemon.tail(),
            ].join("\n"),
            [apiKey],
          );
        const taskQueries = () =>
          linear.searchRequests.filter((request) => deltaBound(request.filter) === undefined);
        const settledRun = (key: string) =>
          daemon.waitFor(
            `the run for ${key} to settle`,
            () => daemon.runRecords(key).find((run) => run.status !== "in_progress"),
            60_000,
          );

        const earlier = await linear.createTicket({
          title: "Handled before the failure",
          body: "# Earlier\n\nChange the greeting to Hello, world!\n",
        });
        const later = await linear.createTicket({
          title: "Becomes ready during the failure",
          body: "# Later\n\nChange the greeting to Hello, world!\n",
          state: BACKLOG,
        });

        await daemon.prepare();
        daemon.start();
        await daemon.waitForReady();

        // Positive control: a healthy poll picks up and runs the ready issue.
        expect((await settledRun(earlier.key)).status, detail("control")).toBe("succeeded");
        await waitForPollTicks(daemon, taskQueries, () => true, 2);
        expect(daemon.logs, detail("control")).not.toContain("polling tick failed");

        const applies = scenario.taskQueryOnly
          ? (filter: unknown) => deltaBound(filter) === undefined
          : undefined;
        linear.searchFailures.set(scenario.failure, applies);
        const failureStart = linear.searchRequests.length;
        const failed = () =>
          linear.searchRequests.slice(failureStart).filter((request) => request.failure);
        await waitForPollTicks(daemon, failed, () => true, 1);
        const cursor = daemon.pollCursor("linear");
        expect(cursor, detail("first failed poll")).toBeDefined();

        linear.moveTicket(later.key, linear.statuses.todo);
        await waitForPollTicks(daemon, failed, () => true, 3);
        let report = detail("during the failure");
        expect(daemon.running, report).toBe(true);
        expect(daemon.runRecords(later.key), report).toEqual([]);
        expect(daemon.runRecords(), report).toHaveLength(1);
        expect(daemon.agentInvocations(), report).toHaveLength(1);
        expect(daemon.pollCursor("linear"), report).toBe(cursor);
        for (const line of scenario.logged(new URL(linear.url).host)) {
          const logged = daemon.logs.split("\n").filter((entry) => entry.includes(FAILURE_LOG));
          expect(logged.join("\n"), report).toContain(line);
        }

        const recoveryStart = linear.searchRequests.length;
        linear.searchFailures.set(undefined);
        expect((await settledRun(later.key)).status, detail("recovery")).toBe("succeeded");
        await waitForPollTicks(daemon, taskQueries, () => true, 3);

        report = detail("after recovery");
        // Every delta from the failure up to the first healthy one asked from
        // the same saved cursor.
        const frozen = new Date(Number(cursor) - DELTA_LOOKBACK_MS).toISOString();
        const bounds = linear.searchRequests
          .slice(failureStart, recoveryStart)
          .concat(
            linear.searchRequests
              .slice(recoveryStart)
              .filter((request) => deltaBound(request.filter) !== undefined)
              .slice(0, 1),
          )
          .map((request) => deltaBound(request.filter))
          .filter((bound) => bound !== undefined);
        expect(bounds.length, report).toBeGreaterThan(1);
        expect(new Set(bounds), report).toEqual(new Set([frozen]));
        expect(Number(daemon.pollCursor("linear")), report).toBeGreaterThan(Number(cursor));
        expect(daemon.runRecords(later.key), report).toHaveLength(1);
        expect(daemon.runRecords(earlier.key), report).toHaveLength(1);
        expect(daemon.agentInvocations(), report).toHaveLength(2);
        expect(daemon.running, report).toBe(true);

        // A boolean, so a leak never prints the key in the assertion diff.
        const leaked = [apiKey, encodeURIComponent(apiKey)].some((key) =>
          daemon.logs.includes(key),
        );
        expect(leaked, "the Linear API key reached the worker output").toBe(false);
        expect(linear.unauthorizedRequests, report).toBe(0);
        expect(linear.unexpectedOperations, report).toEqual([]);
        expect(proxy.requests(), report).toEqual([]);
      } catch (error) {
        failure = error;
      } finally {
        // Attempt every step, even when an earlier one fails.
        const cleanups = await Promise.allSettled([
          worker?.dispose(),
          tracker?.cleanup(),
          proxy?.close(),
        ]);
        const residue = cleanups.flatMap((result) =>
          result.status === "rejected" ? [String(result.reason)] : [],
        );
        if (worker && existsSync(worker.root)) residue.push(`temporary directory: ${worker.root}`);
        if (residue.length > 0) {
          const message = `Cleanup left residue:\n${residue.join("\n")}`;
          if (failure) console.error(message);
          else failure = new Error(message);
        }
      }
      if (failure) throw failure;
    },
    120_000,
  );
}
