/**
 * PR-activity part of the demo seed (see `seed.ts`): the auto-merge gate held
 * the open automation PR, so the Pull requests page shows that escalation as
 * the PR's last activity, linked to the run.
 */

import type { Database } from "bun:sqlite";

import type { RunStore } from "../../../code/src/lib/state/run-recorder";

const HELD_PR = { repo: "acme/api", number: 4423 };
const REASON = "src/billing/charges.ts matches deny pattern src/billing/**";

/** Record an escalated auto-merge run on the held PR, with its outcome stage. */
export function seedAutoMergeHold(input: { db: Database; store: RunStore; startedAt: number }) {
  const prUrl = `https://github.com/${HELD_PR.repo}/pull/${HELD_PR.number}`;
  const id = input.store.createRun({
    origin: "auto_merge",
    repo: HELD_PR.repo,
    prNumber: HELD_PR.number,
    prUrl,
    harness: "claude-code",
  });
  const finishedAt = input.startedAt + 60_000;
  input.db.run(
    `UPDATE runs SET started_at = ?, finished_at = ?, status = 'escalated', outcome_reason = ?,
       step_active = 0
     WHERE id = ?`,
    [input.startedAt, finishedAt, REASON, id],
  );
  input.db.run(
    `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
     VALUES (?, 'outcome', 'escalated', ?, NULL, ?)`,
    [id, REASON, finishedAt],
  );
}

const MIN = 60_000;

/** Automation runs that did their job without opening a PR; older than each cron's latest run. */
export const SHIPPED_AUTOMATION_RUNS = [
  {
    start: 1860,
    automation: "log-triage",
    repo: "api",
    dur: 9,
    reason: "Triaged 14 new error groups and filed 2 tickets; no code change needed",
  },
  {
    start: 13_900,
    automation: "security-audit",
    repo: "api",
    dur: 11,
    reason: "Posted the weekly audit report; no high-severity findings",
  },
  {
    start: 12_500,
    automation: "docs-drift",
    repo: "web",
    dur: 8,
    reason: "Updated the docs drift report in the tracker",
  },
].map((run) => ({
  ...run,
  repo: run.repo as "api" | "web",
  origin: "scheduled" as const,
  status: "succeeded" as const,
  harness: "claude-code" as const,
}));

/** Agent PRs auto-merge merged right after the agent's run, by number. */
const AUTO_MERGED_AGENT_PRS = [4415, 1873, 1852];

/** Teammates' PRs (not in `agent_prs`) auto-merge merged, and minutes ago. */
const TEAMMATE_AUTO_MERGES = [
  { repo: "acme/web", number: 1880, start: 310 },
  { repo: "acme/api", number: 4421, start: 2950 },
  { repo: "acme/infra", number: 601, start: 8700 },
  { repo: "acme/web", number: 1862, start: 15_400 },
];

/**
 * Record succeeded auto-merge runs (the gate merged the PR), for agent PRs
 * and teammates' PRs alike, so Stats has auto-merged work in its "shipped"
 * metric. A PR not in `agent_prs` reads as a teammate's.
 */
export function seedAutoMerges(input: {
  db: Database;
  store: RunStore;
  runs: readonly { start: number; dur?: number; repo: string; pr?: number; open?: boolean }[];
  ago: (minutes: number) => number;
}) {
  const agentMerges = AUTO_MERGED_AGENT_PRS.map((number) => {
    const run = input.runs.find((r) => r.pr === number && !r.open);
    if (!run) throw new Error(`demo seed: no merged agent PR #${number}`);
    const startedAt = input.ago(run.start) + (run.dur ?? 0) * MIN;
    return { repo: `acme/${run.repo}`, number, startedAt };
  });
  const teammateMerges = TEAMMATE_AUTO_MERGES.map((merge) => ({
    ...merge,
    startedAt: input.ago(merge.start),
  }));
  for (const merge of [...agentMerges, ...teammateMerges]) {
    const prUrl = `https://github.com/${merge.repo}/pull/${merge.number}`;
    const id = input.store.createRun({
      origin: "auto_merge",
      repo: merge.repo,
      prNumber: merge.number,
      prUrl,
      harness: "claude-code",
    });
    const finishedAt = merge.startedAt + 90_000;
    const reason = "All gates passed; merged with squash";
    input.db.run(
      `UPDATE runs SET started_at = ?, finished_at = ?, status = 'succeeded', outcome_reason = ?,
         step_active = 0
       WHERE id = ?`,
      [merge.startedAt, finishedAt, reason, id],
    );
    input.db.run(
      `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
       VALUES (?, 'outcome', 'succeeded', ?, NULL, ?)`,
      [id, reason, finishedAt],
    );
  }
}
