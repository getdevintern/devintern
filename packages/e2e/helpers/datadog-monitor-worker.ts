/**
 * A `GitHubOfflineWorker` whose only work source is one Datadog error monitor,
 * and the waits its tests share.
 *
 * `site` only accepts real Datadog sites, so `datadog-redirect-preload.cjs`
 * sends `https://api.<site>` to `FakeDatadogServer`.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FakeDatadogServer } from "../providers/fake-datadog";
import type { GitHubOfflineWorker } from "./github-offline-worker";
import { redactSecrets } from "./tracker-forge-pr";
import type { WorkerFixture } from "./worker";

const PRELOAD = resolve(import.meta.dir, "datadog-redirect-preload.cjs");

export const DISPLAY_ID = "datadog-c1726a66-1f64";
export const TASK_KEY = `errors-${DISPLAY_ID}`;

const MONITOR = `
[[error_monitors]]
id = "errors"
provider = "datadog"
repo = "fixture"
service = "e2e-service"
site = "datadoghq.eu"
query = "env:production OR env:staging"
poll_interval = 1
min_occurrences = 1
max_per_tick = 1
`;

/** Prepare the worker with the monitor, reading `datadog` with `token`. */
export async function setupDatadogMonitor(
  offline: GitHubOfflineWorker,
  datadog: FakeDatadogServer,
  token: string,
): Promise<WorkerFixture> {
  await offline.setup();
  const { worker } = offline;
  const path = join(worker.workspaceDir, "workspace.toml");
  writeFileSync(path, `${readFileSync(path, "utf8")}\n${MONITOR}`);
  worker.env.DATADOG_ACCESS_TOKEN = token;
  worker.env.E2E_DATADOG_API_URL = datadog.url;
  worker.env.BUN_OPTIONS = `${worker.env.BUN_OPTIONS ?? ""} --preload=${PRELOAD}`.trim();
  return worker;
}

/** Redacted diagnostics and the waits on runs and polls. */
export function datadogMonitorWaits(
  worker: WorkerFixture,
  datadog: FakeDatadogServer,
  secrets: readonly string[],
) {
  return {
    diagnostics: () =>
      redactSecrets(
        [
          `runs: ${JSON.stringify(worker.runRecords())}`,
          `searches: ${datadog.searches.length}, details: ${datadog.detailsReads.length}`,
          `unexpected requests: ${JSON.stringify(datadog.unexpectedRequests)}`,
          worker.tail(),
        ].join("\n"),
        secrets,
      ),
    /** Wait until at least `count` runs exist and none is in progress. */
    settledRuns: (count: number) =>
      worker.waitFor(
        `${count} settled run(s)`,
        () => {
          const runs = worker.runRecords();
          return runs.length >= count && runs.every((run) => run.status !== "in_progress")
            ? runs
            : undefined;
        },
        60_000,
      ),
    /** Wait for two more issue searches, so at least one whole poll ran after the call. */
    morePolls: async () => {
      const before = datadog.searches.length;
      await worker.waitFor(
        "two more polls",
        () => (datadog.searches.length >= before + 2 ? true : undefined),
        20_000,
      );
    },
  };
}
