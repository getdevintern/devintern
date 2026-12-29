/**
 * A Datadog issue whose details could not be read is not lost: the built worker
 * claims it only once it can start the run, so a worker killed during the read,
 * or throttled by it, picks the issue up again.
 *
 * Datadog and GitHub are loopback fakes; see `helpers/datadog-monitor-worker.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readQueueRows } from "../../helpers/dashboard";
import {
  TASK_KEY,
  datadogMonitorWaits,
  setupDatadogMonitor,
} from "../../helpers/datadog-monitor-worker";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { containsSecret } from "../../helpers/notification-delivery";
import { redactSecrets } from "../../helpers/tracker-forge-pr";
import { cliPath } from "../../helpers/worker";
import type { WorkerFixture } from "../../helpers/worker";
import { FakeDatadogServer } from "../../providers/fake-datadog";

const cliTest = test.skipIf(!existsSync(cliPath));
const STACK_FRAME = "at greet (src/greeting.ts:1)";
/** Several poll intervals long, so polls inside the window are really skipped. */
const RETRY_AFTER_SECONDS = 8;

interface Scenario extends ReturnType<typeof datadogMonitorWaits> {
  worker: WorkerFixture;
  datadog: FakeDatadogServer;
  /** Dedupe claims of the monitor. */
  claims: () => string[];
  /** Exactly one successful run and one pull request, unchanged by later polls. */
  expectOneFix: () => Promise<void>;
}

/** Run `body` on a prepared, not yet started worker, then check for leaks and clean up. */
async function withMonitor(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const token = `ddsat_e2e${crypto.randomUUID().replaceAll("-", "")}`;
  const secrets = [token];
  const datadog = new FakeDatadogServer({ expectedToken: token });
  let offline: GitHubOfflineWorker | undefined;
  try {
    offline = new GitHubOfflineWorker();
    const worker = await setupDatadogMonitor(offline, datadog, token);
    const { github } = offline;
    secrets.push(github.token);
    const waits = datadogMonitorWaits(worker, datadog, secrets);
    const { diagnostics, settledRuns, morePolls } = waits;
    const claims = () =>
      readQueueRows<{ external_id: string }>(
        worker.dbPath,
        "processed_events",
        "SELECT external_id FROM processed_events WHERE source = 'errors:datadog:errors'",
      ).map((row) => row.external_id);
    const expectOneFix = async () => {
      await settledRuns(1);
      await morePolls();
      const runs = worker.runRecords();
      expect(runs, diagnostics()).toHaveLength(1);
      expect(runs[0], diagnostics()).toMatchObject({
        origin: "error_monitor",
        tracker: "datadog",
        status: "succeeded",
        task_key: TASK_KEY,
      });
      expect(github.pullCreateAttempts, diagnostics()).toHaveLength(1);
      expect(github.created?.head, diagnostics()).toBe(`feature/${TASK_KEY}`);
      expect(claims(), diagnostics()).toEqual([datadog.issue.id]);
    };
    await body({ ...waits, worker, datadog, claims, expectOneFix });
    expect(datadog.unexpectedRequests, diagnostics()).toEqual([]);
    expect(containsSecret(worker.logs, secrets), "a fake token in the worker output").toBe(false);
  } catch (error) {
    // The fixture's own wait errors quote the worker log unredacted.
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
    if (!containsSecret(text, secrets)) throw error;
    // oxlint-disable-next-line preserve-caught-error -- the cause would print the token
    throw new Error(redactSecrets(text, secrets));
  } finally {
    try {
      await datadog.cleanup();
    } finally {
      await offline?.dispose();
    }
  }
}

cliTest(
  "a worker killed while it reads Datadog issue details fixes the issue once after a restart",
  async () => {
    await withMonitor(async ({ worker, datadog, claims, diagnostics, expectOneFix }) => {
      datadog.holdDetails();
      worker.start();
      await worker.waitFor("the held details read", () => datadog.detailsReads[0]);
      await worker.crash();

      expect(worker.runRecords(), diagnostics()).toEqual([]);
      expect(claims(), diagnostics()).toEqual([]);
      const readsBeforeRestart = datadog.detailsReads.length;

      datadog.releaseDetails();
      // `start` clears the captured output, so `withMonitor` checks only the second worker's.
      const crashed = worker.logs;
      worker.start();
      await worker.waitForReady();
      await expectOneFix();
      expect(datadog.detailsReads, diagnostics()).toHaveLength(readsBeforeRestart + 1);
      const token = worker.env.DATADOG_ACCESS_TOKEN!;
      expect(containsSecret(crashed, [token]), "the token in the killed worker's output").toBe(
        false,
      );
    });
  },
  180_000,
);

cliTest(
  "a rate-limited Datadog details read waits out Retry-After, then the issue is fixed once with its stack trace",
  async () => {
    await withMonitor(async ({ worker, datadog, claims, diagnostics, expectOneFix }) => {
      const sourceStatus = () =>
        readQueueRows<{ status: string; checked_at: number; retry_after_at: number | null }>(
          worker.dbPath,
          "source_status",
          "SELECT status, checked_at, retry_after_at FROM source_status WHERE provider = 'datadog' AND source_id = 'errors'",
        )[0];
      datadog.detailsFailure = { status: 429, retryAfterSeconds: RETRY_AFTER_SECONDS };
      worker.start();
      await worker.waitForReady();

      const limited = await worker.waitFor("the rate-limited source", () => {
        const row = sourceStatus();
        return row?.status === "rate-limited" ? row : undefined;
      });
      const retryAfterAt = limited.retry_after_at!;
      expect(retryAfterAt, diagnostics()).toBe(limited.checked_at + RETRY_AFTER_SECONDS * 1000);
      // A poll came due inside the window and was skipped.
      await worker.waitForOutput(
        /\[errors:datadog:errors\] rate-limited; skipping reads until/,
        20_000,
        "a poll skipped inside the retry window",
      );
      expect(worker.runRecords(), diagnostics()).toEqual([]);
      expect(claims(), diagnostics()).toEqual([]);

      // Datadog would answer from here on: only the window keeps the worker away.
      datadog.detailsFailure = undefined;
      await expectOneFix();
      // One search and one details read before the window, and nothing inside it.
      const firstAfterWindow = datadog.requestTimes[2]!;
      expect(firstAfterWindow, diagnostics()).toBeGreaterThanOrEqual(retryAfterAt);
      expect(datadog.detailsReads, diagnostics()).toHaveLength(2);
      expect(sourceStatus()?.status, diagnostics()).toBe("ok");

      const taskDir = join(worker.workspaceDir, "error-fixes");
      const taskFiles = readdirSync(taskDir);
      expect(taskFiles, diagnostics()).toHaveLength(1);
      expect(readFileSync(join(taskDir, taskFiles[0]!), "utf8")).toContain(STACK_FRAME);
    });
  },
  180_000,
);
