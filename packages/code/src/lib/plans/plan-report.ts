/**
 * The final report of a plan: markdown built from what the plan recorded (its
 * tasks and their results, conformance verdicts, contract changes, supervisor
 * actions and open follow-ups). It is written once when a plan completes or is
 * cancelled, stored on the plan, shown on the plan page, returned by
 * `get_plan`, and sent through the notification mechanism.
 */

import { InjectedTaskStore } from "../state/injected-tasks";
import { RunStore } from "../state/run-recorder";
import { PlanStore } from "../state/plans";
import type { PlanEvent, PlanReportOutcome } from "../state/plans";
import { dashboardUrlFor } from "../worker/service-report";
import { injectedRunScope } from "../workspace/injected-task-runs";
import { workspaceDbPath } from "../workspace/paths";
import { parsePair } from "./interface-check";
import { notifyPlanReport } from "./plan-notifications";
import { readPlanView } from "./plan-view";
import type { PlanTaskView, PlanView } from "./plan-view";

/** Events the report reads; enough for any plan the supervisor can run. */
const REPORT_EVENT_LIMIT = 2_000;

/** Event kinds that are actions of the supervisor or its rules. */
const ACTION_KINDS = new Set([
  "supervisor_retry",
  "supervisor_update_task",
  "supervisor_add_dependency",
  "supervisor_add_task",
  "supervisor_amend_contract",
  "supervisor_accept_verdict",
  "supervisor_accept_partial",
  "retry_scheduled",
  "retry_after_limit",
  "dependents_blocked",
  "action_refused",
  "supervisor_capped",
]);

/** Facts the report needs that the plan view does not carry. */
export interface ReportFacts {
  outcome: PlanReportOutcome;
  /** Epoch ms the plan ended (its `completed` or `cancelled` event). */
  endedAt: number;
  /** Runs the plan's tasks made, including retries. */
  runs: number;
  /** Why it was cancelled, when a reason was given. */
  cancelReason?: string;
}

/** How long, as people read it ("2h 5m"). */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

const OUTCOME_LABEL: Record<PlanReportOutcome, string> = {
  completed: "Completed",
  blocked: "Ended blocked: some tasks did not finish",
  cancelled: "Cancelled",
};

/** The report's outcome: how the plan's status and its tasks read together. */
export function reportOutcome(view: Pick<PlanView, "status" | "tasks">): PlanReportOutcome {
  if (view.status === "cancelled") return "cancelled";
  const unfinished = view.tasks.some((task) => task.status !== "done");
  return unfinished ? "blocked" : "completed";
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function taskOutcome(task: PlanTaskView): string {
  switch (task.status) {
    case "done":
      return task.result?.outcome ? `done (${task.result.outcome})` : "done";
    case "failed":
      return `failed${task.result?.error ? `: ${task.result.error}` : ""}`;
    case "cancelled":
      return "cancelled";
    case "not_enqueued":
      return "never enqueued";
    case "pruned":
      return "no longer in the queue";
    default:
      return `${task.status}${task.blockedBy ? ` (blocked by ${task.blockedBy.join(", ")})` : ""}`;
  }
}

function pullRequest(task: PlanTaskView): string {
  const pr = task.result?.prUrl;
  if (!pr) return "none";
  return `${pr} (${task.result?.prState ?? "open"})`;
}

function interfaceLines(task: PlanTaskView): string[] {
  return (task.interfaces ?? []).flatMap((review) => [
    `- Interfaces with ${review.with}: ${review.verdict}${review.accepted ? " (accepted)" : ""}`,
    ...review.items.map(
      (item) => `  - ${item.producer} → ${item.consumer}: ${item.detail} (${item.evidence})`,
    ),
  ]);
}

/** What the task's latest attempt reported as missing when it ended `partial`. */
function partialCaveat(view: PlanView, task: PlanTaskView): string | undefined {
  if (!task.taskKey || task.status !== "done") return undefined;
  const latest = view.events
    .filter(
      (event) =>
        event.detail.taskKey === task.taskKey &&
        (event.kind === "task_started" ||
          (event.kind === "needs_judgment" && event.detail.trigger === "partial")),
    )
    .at(-1);
  return latest?.kind === "needs_judgment" ? text(latest.detail.reason) : undefined;
}

function taskSection(view: PlanView, task: PlanTaskView): string[] {
  const caveat = partialCaveat(view, task);
  const lines = [
    `### ${task.localId}: ${task.title}`,
    `- Repo: ${task.repo}`,
    `- Outcome: ${taskOutcome(task)}`,
    ...(caveat ? [`- Caveat: ${caveat}`] : []),
    `- Pull request: ${pullRequest(task)}`,
  ];
  const conformance = task.conformance;
  if (!conformance) {
    lines.push("- Conformance: not reviewed", ...interfaceLines(task));
    return lines;
  }
  lines.push(`- Conformance: ${conformance.verdict.replace("_", " ")}`);
  for (const item of conformance.items.filter((entry) => entry.status !== "met")) {
    lines.push(
      `  - ${item.status}: ${item.requirement}${item.evidence ? ` (${item.evidence})` : ""}`,
    );
  }
  lines.push(...interfaceLines(task));
  return lines;
}

function bullets(lines: readonly string[]): string[] {
  return lines.length > 0 ? lines.map((line) => `- ${line}`) : ["None."];
}

function stamp(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function describeAction(event: PlanEvent): string {
  const pair = parsePair(event.detail.pair);
  const subject = pair ? pair.join(" and ") : text(event.detail.localId);
  const reason = text(event.detail.reason);
  const label = event.kind
    .replace(/^supervisor_/, "")
    .replace(/_/g, " ")
    .trim();
  return `${stamp(event.at)} ${label}${subject ? ` ${subject}` : ""}${reason ? `: ${reason}` : ""}`;
}

/** Whether the supervisor accepted the verdict given at `since`. */
function gapsAccepted(view: PlanView, taskKey: string | undefined, since: number): boolean {
  return view.events.some(
    (event) =>
      event.kind === "supervisor_accept_verdict" &&
      event.detail.taskKey === taskKey &&
      event.at >= since,
  );
}

/** One line per pair whose latest paired review is a mismatch nobody accepted. */
function interfaceFollowUps(tasks: readonly PlanTaskView[]): string[] {
  const seen = new Set<string>();
  return tasks.flatMap((task) => {
    seen.add(task.localId);
    // Both tasks of a pair carry the verdict: list it under the first one only.
    return (task.interfaces ?? [])
      .filter(
        (review) => review.verdict === "mismatch" && !review.accepted && !seen.has(review.with),
      )
      .map((review) => `${task.localId} and ${review.with} have an unresolved interface mismatch`);
  });
}

function followUps(view: PlanView): string[] {
  const lines: string[] = [];
  for (const question of view.questions.filter((entry) => entry.status === "open")) {
    lines.push(`Open question: ${question.question}`);
  }
  for (const task of view.tasks) {
    if (task.status === "failed" || task.status === "cancelled") {
      lines.push(
        `${task.localId} ${task.status}${task.result?.error ? `: ${task.result.error}` : ""}`,
      );
    } else if (task.status !== "done") {
      lines.push(`${task.localId} did not run (${taskOutcome(task)})`);
    }
    if (
      task.conformance &&
      task.conformance.verdict !== "conforms" &&
      !gapsAccepted(view, task.taskKey, task.conformance.at)
    ) {
      lines.push(
        `${task.localId} has unresolved conformance findings (${task.conformance.verdict.replace("_", " ")})`,
      );
    }
    if (task.result?.prUrl && (task.result.prState ?? "open") === "open") {
      lines.push(`Review and merge ${task.result.prUrl} (${task.localId})`);
    }
  }
  lines.push(...interfaceFollowUps(view.tasks));
  return lines;
}

/**
 * Build the final report in markdown.
 *
 * @param view - The plan as the views show it (all events)
 * @param facts - Outcome, end time and run count
 */
export function buildPlanReport(view: PlanView, facts: ReportFacts): string {
  const started = view.events.find((event) => event.kind === "enqueued")?.at ?? view.createdAt;
  const contractChanges = view.events
    .filter((event) => event.kind === "supervisor_amend_contract")
    .map(describeAction);
  const actions = view.events.filter((event) => ACTION_KINDS.has(event.kind)).map(describeAction);
  return [
    `# Plan report: ${view.title}`,
    "",
    `- Status: ${OUTCOME_LABEL[facts.outcome]}`,
    `- Plan: ${view.id}`,
    `- Tasks: ${view.progress.done} of ${view.progress.total} done`,
    `- Total time: ${formatDuration(facts.endedAt - started)}`,
    `- Runs: ${facts.runs}`,
    ...(facts.cancelReason ? [`- Cancelled because: ${facts.cancelReason}`] : []),
    "",
    "## Goal",
    view.goal,
    "",
    "## Tasks",
    ...view.tasks.flatMap((task) => [...taskSection(view, task), ""]),
    "## Contract changes",
    ...bullets(contractChanges),
    "",
    "## Supervisor actions",
    ...bullets(actions),
    "",
    "## Open follow-ups",
    ...bullets(followUps(view)),
    "",
  ].join("\n");
}

/** Runs the plan's tasks made, counted from the run history. */
function countRuns(dbPath: string, view: PlanView): number {
  let store: RunStore | undefined;
  try {
    store = new RunStore(dbPath, { readonly: true });
    let total = 0;
    for (const task of view.tasks) {
      if (!task.taskKey) continue;
      const scope = injectedRunScope(task);
      total += store
        .listRuns({ taskKey: task.taskKey, limit: 500, offset: 0 })
        .filter((run) => run.origin === scope.origin && run.repo === scope.repo).length;
    }
    return total;
  } catch {
    return 0;
  } finally {
    store?.close();
  }
}

/** Where the report is told about the plan's page, and the clock. */
export interface PublishOptions {
  now?: () => number;
}

/**
 * Write, store and announce the final report of a plan that ended (completed
 * or cancelled). Idempotent: a plan keeps its first report and is announced
 * once. Best-effort by design of the callers: it throws only on a store
 * failure.
 *
 * @returns The stored report's outcome, or null when the plan is unknown, still
 *   open, or already has a report
 */
export function publishPlanReport(
  workspaceDir: string,
  planId: string,
  options: PublishOptions = {},
): PlanReportOutcome | null {
  const now = options.now?.() ?? Date.now();
  const dbPath = workspaceDbPath(workspaceDir);
  const view = readPlanView(workspaceDir, planId, REPORT_EVENT_LIMIT);
  if (!view || (view.status !== "completed" && view.status !== "cancelled")) return null;
  const ended = [...view.events]
    .reverse()
    .find((event) => event.kind === "completed" || event.kind === "cancelled");
  const outcome = reportOutcome(view);
  const cancelReason = ended?.kind === "cancelled" ? text(ended.detail.reason) : "";
  const markdown = buildPlanReport(view, {
    outcome,
    endedAt: ended?.at ?? now,
    runs: countRuns(dbPath, view),
    ...(cancelReason ? { cancelReason } : {}),
  });
  const plans = new PlanStore(dbPath);
  const queue = new InjectedTaskStore(dbPath);
  try {
    if (!plans.setReport(planId, markdown, outcome, now)) return null;
    plans.appendEvent(planId, "report_written", "system", { outcome }, now);
    const base = dashboardUrlFor(workspaceDir);
    const url = base
      ? `${base.replace(/\/+$/, "")}/#/plans/${encodeURIComponent(planId)}`
      : undefined;
    queue.immediateTransactionOn((db) =>
      notifyPlanReport(
        db,
        { id: planId, title: view.title, ...(url ? { url } : {}) },
        { outcome, markdown },
        options.now,
      ),
    );
    return outcome;
  } finally {
    plans.close();
    queue.close();
  }
}
