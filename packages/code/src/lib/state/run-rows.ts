/**
 * SQLite row mapping for `RunStore` (see `run-store.ts`).
 *
 * Turns raw `runs` / `run_stages` rows into {@link RunRecord} and
 * {@link RunStageRecord} values (NULL columns become absent fields), and turns
 * a {@link RunFilter}'s exact-match fields into a WHERE clause and bind params.
 */
import { modelRoutingFromRow } from "./run-model-routing";
import { isRunOutcomeClass, isRunWorkStatus } from "./run-outcome";
import type {
  RunFilter,
  RunOrigin,
  RunRecord,
  RunStage,
  RunStageRecord,
  RunStatus,
  StageStatus,
} from "./run-types";

/** A nullable column read as an optional field: SQL NULL becomes `undefined`. */
function nullable<T>(value: unknown): T | undefined {
  return (value as T | null) ?? undefined;
}

/** A column kept only when it holds a string. */
function stringColumn(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** A column kept only when it holds a number. */
function numberColumn(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** The push recorded on a `runs` row, when there is one. */
function pushFromRow(row: Record<string, unknown>): Pick<RunRecord, "push"> {
  const branch = stringColumn(row.push_branch);
  const sha = stringColumn(row.push_sha);
  if (!branch || !sha) return {};
  const before = stringColumn(row.push_before);
  return {
    push: {
      branch,
      sha,
      ...(before ? { before } : {}),
      ...(row.push_confirmed === 1 ? { confirmed: true } : {}),
    },
  };
}

/** Map a `runs` row to a {@link RunRecord}. */
export function runFromRow(row: Record<string, unknown>): RunRecord {
  return {
    id: row.id as number,
    origin: row.origin as RunOrigin,
    queueClaim: nullable<string>(row.queue_claim),
    taskKey: nullable<string>(row.task_key),
    tracker: nullable<string>(row.tracker),
    team: nullable<string>(row.team),
    harness: nullable<string>(row.harness),
    branch: nullable<string>(row.branch),
    repo: nullable<string>(row.repo),
    prNumber: nullable<number>(row.pr_number),
    prUrl: nullable<string>(row.pr_url),
    status: row.status as RunStatus,
    outcomeReason: nullable<string>(row.outcome_reason),
    startedAt: row.started_at as number,
    finishedAt: nullable<number>(row.finished_at),
    attempt: nullable<number>(row.attempt),
    automationId: nullable<string>(row.automation_id),
    dashboardChatId: nullable<string>(row.dashboard_chat_id),
    dashboardProposalId: nullable<string>(row.dashboard_proposal_id),
    dashboardActor: nullable<string>(row.dashboard_actor),
    ticketKey: nullable<string>(row.ticket_key),
    ticketUrl: nullable<string>(row.ticket_url),
    taskDescription: nullable<string>(row.task_description),
    step: stringColumn(row.step),
    stepStartedAt: numberColumn(row.step_started_at),
    stepActive: row.status === "in_progress" && row.step_active === 1,
    cleanStop: (row.clean_stop as number | null) === 1 ? true : undefined,
    prFailure: stringColumn(row.pr_failure),
    ...pushFromRow(row),
    outcomeClass: isRunOutcomeClass(row.outcome_class) ? row.outcome_class : undefined,
    failureStage: stringColumn(row.failure_stage),
    failureCause: stringColumn(row.failure_cause),
    workStatus: isRunWorkStatus(row.work_status) ? row.work_status : undefined,
    workRef: stringColumn(row.work_ref),
    ...modelRoutingFromRow(row),
    ...(row.trial === 1
      ? { trial: true as const, trialSchedule: stringColumn(row.trial_schedule) }
      : {}),
    ...(numberColumn(row.owner_pid) !== undefined ? { ownerPid: numberColumn(row.owner_pid) } : {}),
    ...(numberColumn(row.owner_started_at) !== undefined
      ? { ownerStartedAt: numberColumn(row.owner_started_at) }
      : {}),
  };
}

/** Map a `run_stages` row to a {@link RunStageRecord}. */
export function stageFromRow(row: Record<string, unknown>): RunStageRecord {
  return {
    id: row.id as number,
    runId: row.run_id as number,
    stage: row.stage as RunStage,
    status: row.status as StageStatus,
    summary: nullable<string>(row.summary),
    detail: nullable<string>(row.detail),
    createdAt: row.created_at as number,
    ...(typeof row.started_at === "number" ? { startedAt: row.started_at } : {}),
  };
}

/** Filter fields and the `runs` column each one matches, in clause order. */
const FILTER_COLUMNS: ReadonlyArray<readonly [Exclude<keyof RunFilter, "trial">, string]> = [
  ["taskKey", "task_key"],
  ["status", "status"],
  ["origin", "origin"],
  ["automationId", "automation_id"],
  ["proposalId", "dashboard_proposal_id"],
  ["outcomeClass", "outcome_class"],
];

/** WHERE clause and bind params for a {@link RunFilter}, except `search` and `trial` (see `run-search.ts`). */
export function runFilterClause(filter: RunFilter): {
  where: string;
  params: (string | number)[];
} {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  for (const [field, column] of FILTER_COLUMNS) {
    const value = filter[field];
    if (value) {
      clauses.push(`${column} = ?`);
      params.push(value);
    }
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}
