/**
 * Retry-history part of the demo seed (see `seed.ts`): a failed ticket run
 * retried twice from the dashboard. The first retry deferred on an agent
 * usage limit, the second succeeded, so the failed run's "Retry history"
 * links both resulting runs with their statuses.
 */

import type { Database } from "bun:sqlite";

import type { RunStore } from "../../../code/src/lib/state/run-recorder";
import { RunRetryAuditStore } from "../../../code/src/lib/state/run-retry";

/** Ticket whose failed run the demo retried. */
export const RETRIED_TASK = {
  key: "PROJ-1931",
  title: "Retry outbound webhook deliveries on 5xx responses",
  ticketUrl: "https://acme.atlassian.net/browse/PROJ-1931",
} as const;

interface SeededRun {
  startedAt: number;
  finishedAt: number;
  status: "failed" | "deferred" | "succeeded";
  reason: string;
  attempt: number;
  pr?: number;
  /** Queue claim of the retry that started this run (links its audit entry). */
  queueClaim?: string;
}

/** Write the original failed run, its two retries' runs, and their audit entries. */
export function seedRetries(input: {
  db: Database;
  store: RunStore;
  dbPath: string;
  ago: (minutes: number) => number;
}): number {
  const { ago } = input;
  const firstRetryAt = ago(95);
  const secondRetryAt = ago(41);
  const original = createRun(input, {
    startedAt: ago(140),
    finishedAt: ago(118),
    status: "failed",
    reason: "Verification failed: the delivery retry test timed out waiting for the mock endpoint.",
    attempt: 1,
  });
  createRun(input, {
    startedAt: firstRetryAt + 4_000,
    finishedAt: firstRetryAt + 5_000,
    status: "deferred",
    reason: "Agent usage limit reached; resets at 18:00 UTC.\nThe worker retries automatically.",
    attempt: 2,
    queueClaim: "demo-retry-1",
  });
  createRun(input, {
    startedAt: secondRetryAt + 3_000,
    finishedAt: ago(19),
    status: "succeeded",
    reason: "Opened pull request #1937",
    attempt: 3,
    pr: 1937,
    queueClaim: "demo-retry-2",
  });
  const audit = new RunRetryAuditStore(input.dbPath);
  for (const [createdAt, pid, queueClaim] of [
    [firstRetryAt, 48211, "demo-retry-1"],
    [secondRetryAt, 49007, "demo-retry-2"],
  ] as const) {
    audit.record({
      runId: original,
      taskKey: RETRIED_TASK.key,
      actor: "local-dashboard",
      action: "triggered",
      command: `devintern ${RETRIED_TASK.key} --force`,
      pid,
      queueClaim,
      createdAt,
    });
  }
  audit.close();
  return original;
}

function createRun(input: { db: Database; store: RunStore }, run: SeededRun): number {
  const id = input.store.createRun({
    origin: "task",
    taskKey: RETRIED_TASK.key,
    tracker: "jira",
    team: "engineering",
    harness: "claude-code",
    branch: `devintern/${RETRIED_TASK.key.toLowerCase()}`,
    repo: "acme/api",
    ticketUrl: RETRIED_TASK.ticketUrl,
    attempt: run.attempt,
    ...(run.queueClaim ? { queueClaim: run.queueClaim } : {}),
  });
  const prUrl = run.pr ? `https://github.com/acme/api/pull/${run.pr}` : null;
  input.db.run(
    `UPDATE runs SET started_at = ?, finished_at = ?, status = ?, outcome_reason = ?,
       pr_number = ?, pr_url = ?, task_description = ?, step_active = 0
     WHERE id = ?`,
    [
      run.startedAt,
      run.finishedAt,
      run.status,
      run.reason,
      run.pr ?? null,
      prUrl,
      `# ${RETRIED_TASK.title}\n\nSee the ticket for context and acceptance criteria.`,
      id,
    ],
  );
  input.db.run(
    `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
     VALUES (?, 'outcome', ?, ?, NULL, ?)`,
    [id, run.status, run.reason.split("\n", 1)[0] ?? run.reason, run.finishedAt],
  );
  return id;
}
