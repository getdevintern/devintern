/**
 * Advisor part of the demo seed (see `seed.ts`): the run history behind two
 * open findings (CI repairs that change nothing, a failing automation), one
 * dismissed (a quiet nightly sweep), and one skipped check (`review-hold`: the
 * demo has too few auto-merge decisions). The findings come from the real
 * checks, evaluated as if on earlier days, so they have an age. Two worker
 * checkouts hold the files behind two opportunities ("Worth trying"), and
 * `docs-drift` counts as added from its pack, so it has a result.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { packInstallComment } from "../../../code/src/lib/automation/pack-comment";
import { setFindingStatus, storeEvaluation } from "../../../code/src/lib/advisor/evaluate";
import { CI_FIX_NO_CHANGES_REASON } from "../../../code/src/lib/review/ci-fix-no-changes-error";

const DAY = 24 * 60;

/** Nightly automation that reports nothing while no test is flaky. */
export const QUIET_AUTOMATION = "flaky-test-sweep";
export const QUIET_CRON = "30 3 * * *";
const FAILING_AUTOMATION = "repair-failing-main";
const PACK_AUTOMATION = "docs-drift";
const PACK_ADDED_DAYS_AGO = 24;

const shared = { harness: "claude-code", repo: "api" } as const;

/** Older than each automation's latest run in `seed.ts`; `start` is minutes ago. */
export const ADVISOR_RUNS = [
  ...Array.from({ length: 10 }, (_, day) => ({
    ...shared,
    start: day * DAY,
    dur: 24,
    origin: "scheduled" as const,
    status: "succeeded" as const,
    automation: QUIET_AUTOMATION,
    reason: "Ran the suite 20 times; no flaky tests found",
  })),
  ...[2, 3, 4].map((day) => ({
    ...shared,
    start: day * DAY + 52,
    dur: 17,
    origin: "scheduled" as const,
    status: "failed" as const,
    automation: FAILING_AUTOMATION,
    reason: "Verification failed: integration tests could not connect to Redis.",
  })),
  ...[8, 15].map((day, index) => ({
    ...shared,
    repo: "web" as const,
    start: day * DAY,
    dur: 21,
    origin: "scheduled" as const,
    status: "succeeded" as const,
    automation: PACK_AUTOMATION,
    pr: 1851 - index * 22,
  })),
  ...Array.from({ length: 10 }, (_, index) => {
    const unchanged = index % 2 === 0;
    return {
      ...shared,
      start: (index + 5) * DAY + 200,
      dur: 6,
      origin: "ci_fix" as const,
      status: unchanged ? ("failed" as const) : ("succeeded" as const),
      pr: 4330 + index * 4,
      ...(unchanged ? { reason: CI_FIX_NO_CHANGES_REASON } : {}),
    };
  }),
];

/** The workspace configuration with the comment the pack installer writes. */
export function withInstalledPack(toml: string, ago: (minutes: number) => number): string {
  const comment = packInstallComment(
    { id: PACK_AUTOMATION, version: 1, description: "Corrects documentation that drifted." },
    ago(PACK_ADDED_DAYS_AGO * DAY),
  );
  return toml.replace(`[[automations]]\nid = "${PACK_AUTOMATION}"`, (entry) => `${comment}\n${entry}`);
}

/** Files that make a pack worth suggesting: a lockfile in `web`, documentation in `sdk`. */
const CHECKOUT_FILES = [
  "web/base/bun.lock",
  ...["quickstart", "authentication", "pagination", "webhooks", "errors", "retries"].map(
    (page) => `sdk/base/docs/${page}.md`,
  ),
];

/** Store the findings as found six days ago, and dismiss the quiet sweep's. */
export function seedAdvisor(input: {
  dbPath: string;
  workspaceDir: string;
  ago: (minutes: number) => number;
}): void {
  const target = { dbPath: input.dbPath, workspaceDir: input.workspaceDir };
  for (const file of CHECKOUT_FILES) {
    const path = join(input.workspaceDir, "worktrees", file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "Demo checkout file.\n");
  }
  storeEvaluation({ ...target, now: input.ago(6 * DAY) });
  const key = `automation-no-result:${QUIET_AUTOMATION}`;
  const change = setFindingStatus({ ...target, now: input.ago(5 * DAY) }, key, {
    status: "dismissed",
    reason: "Quiet by design: it only reports when a test flakes.",
  });
  if (!change.ok) throw new Error(`demo seed: finding ${key} is ${change.reason}`);
}
