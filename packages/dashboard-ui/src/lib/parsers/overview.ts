/** Parser for `GET /api/overview`. */

import type {
  OverviewCapacity,
  OverviewHarnesses,
  OverviewHarnessEntry,
  OverviewRepoCapacity,
  OverviewResponse,
  OverviewRunningRun,
  OverviewTrackers,
  OverviewTrackerSource,
} from "@/lib/api-overview";
import {
  bool,
  count,
  flag,
  list,
  must,
  nullable,
  num,
  object,
  or,
  response,
  section,
  str,
  tag,
  text,
} from "@/lib/parse";
import { runOrigin } from "./runs";
import { workerStatus } from "./worker";

export const parseOverviewResponse = response(
  object<OverviewResponse>({
    generatedAt: count,
    worker: workerStatus,
    config: section<OverviewResponse["config"]>({
      status: or(tag(), () => "ok"),
      path: text,
      error: str,
    }),
    capacity: section<OverviewCapacity>({
      running: count,
      maxConcurrency: nullable(num),
      perRepo: list(
        object<OverviewRepoCapacity>({
          repo: must(str),
          running: count,
          maxConcurrency: nullable(num),
          configured: flag,
        }),
      ),
      unattributed: count,
      runs: list(
        object<OverviewRunningRun>({
          id: must(num),
          origin: runOrigin,
          taskKey: str,
          repo: str,
          workspaceRepo: str,
          team: str,
          harness: str,
          step: str,
          startedAt: count,
        }),
      ),
    }),
    harnesses: section<OverviewHarnesses>({
      source: or(tag(), () => "default"),
      entries: list(
        object<OverviewHarnessEntry>({
          name: must(str),
          priority: count,
          known: or(bool, () => true),
          active: flag,
          state: or(tag(), () => "unknown"),
          limitedUntil: num,
          lastLimitedAt: num,
          limitEndedAt: num,
        }),
      ),
      active: nullable(str),
      persistedActive: str,
      allExhausted: flag,
      resumesAt: num,
      startFailurePause: bool,
      stateAvailable: or(bool, () => true),
    }),
    trackers: section<OverviewTrackers>({
      mode: or(tag(), () => "none"),
      pollIntervalSeconds: num,
      sources: list(
        object<OverviewTrackerSource>({
          team: str,
          tracker: must(str),
          taskQuery: str,
          repo: str,
          cursorSource: text,
          lastPolledAt: num,
          cursorValue: str,
        }),
      ),
    }),
  }),
);
