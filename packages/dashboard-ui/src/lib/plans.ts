/**
 * Client side of the dashboard's plan API (`/api/plans/*`): the response
 * types, the enqueue, cancel, pause/resume and answer calls, and the
 * dependency outline the plan card and plan page both render.
 *
 * Mirrors `packages/code/src/lib/plans/plan-view.ts`; responses to the POST
 * calls are parsed into {@link PlanActionResult} where they cross into the UI.
 */

export const PLANS_URL = "/api/plans";

export function planUrl(planId: string): string {
  return `${PLANS_URL}/${encodeURIComponent(planId)}`;
}

export type PlanStatus = "draft" | "active" | "completed" | "cancelled";

export type PlanTaskStatus =
  | "not_enqueued"
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "cancelled"
  | "pruned";

export interface PlanProgress {
  total: number;
  done: number;
  settled: number;
}

/** What the plan's supervisor is doing; `inactive` unless the plan is active. */
export type SupervisorState =
  | "idle"
  | "running"
  | "waiting_for_answer"
  | "paused"
  | "usage_limited"
  | "inactive";

export interface PlanSummary {
  id: string;
  title: string;
  status: PlanStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  progress: PlanProgress;
  /** The supervisor is paused. */
  paused: boolean;
  supervisorState: SupervisorState;
  /** Questions waiting for an answer. */
  openQuestions: number;
}

export interface PlansResponse {
  plans: PlanSummary[];
}

export interface PlanTaskResult {
  outcome: string;
  prUrl?: string;
  prState?: "open" | "merged" | "closed";
  runId?: number;
  error?: string;
}

export type ConformanceVerdictKind = "conforms" | "gaps" | "violates_contract";
export type RequirementStatus = "met" | "missing" | "deviates";

/** One requirement the conformance review checked. */
export interface ConformanceItem {
  requirement: string;
  status: RequirementStatus;
  evidence: string;
}

/** The latest conformance review of a task's pull request. */
export interface PlanConformance {
  verdict: ConformanceVerdictKind;
  items: ConformanceItem[];
  at: number;
  prUrl?: string;
}

/** The latest paired interface review of a task with one other task. */
export interface PlanInterfaceReview {
  /** localId of the other task. */
  with: string;
  verdict: "matches" | "mismatch";
  /** The mismatch was accepted as it is. */
  accepted?: boolean;
  items: Array<{ producer: string; consumer: string; detail: string; evidence: string }>;
  at: number;
}

/** The plan's final report. */
export interface PlanReport {
  markdown: string;
  outcome: "completed" | "blocked" | "cancelled";
  createdAt: number;
}

/** A supervisor decision made because of a task's review findings. */
export type PlanTaskDecision = { eventId: number; at: number; reason: string } & (
  | { kind: "follow_up"; localId: string; title: string }
  | { kind: "accepted" }
  | { kind: "contract_amended" }
);

export interface PlanTaskView {
  localId: string;
  title: string;
  /** What the task asks for (Markdown); only while the plan is a draft. */
  brief?: string;
  repo: string;
  dependsOn: string[];
  dependencyMode?: string;
  taskKey?: string;
  status: PlanTaskStatus;
  waitingReason?: string;
  dependencyState?: string;
  /** Plan tasks that failed or were cancelled and keep this one from starting. */
  blockedBy?: string[];
  conformance?: PlanConformance;
  interfaces?: PlanInterfaceReview[];
  /** What the supervisor did about the review findings, oldest first. */
  decisions?: PlanTaskDecision[];
  result?: PlanTaskResult;
}

/** A question the supervisor put to a person. */
export interface PlanQuestion {
  id: number;
  question: string;
  /** Suggested answers; free text is always allowed. */
  options: string[];
  /** The option the supervisor proposes; it is never answered automatically. */
  recommendation?: { option: string; reason?: string };
  status: "open" | "answered";
  answer?: string;
  /** Plan-local id of the task it is about. */
  localId?: string;
  askedBy: string;
  createdAt: number;
  answeredBy?: string;
  answeredAt?: number;
}

/** An instruction given to the supervisor, and its reply once a turn handled it. */
export interface SupervisorInstruction {
  id: number;
  actor: string;
  message: string;
  at: number;
  handledAt?: number;
  reply?: string;
}

/** The supervisor's state and the turns it used against their caps. */
export interface SupervisorUsage {
  state: SupervisorState;
  /** What a running turn is on. */
  detail?: string;
  since?: number;
  /** Epoch ms a usage limit ends. */
  until?: number;
  busiestTask?: { localId: string; turns: number };
  instructions: SupervisorInstruction[];
  /** Turns charged to the cap. */
  turns: number;
  maxTurns: number;
  /** Turns a person's answers and instructions started; not charged. */
  personTurns: number;
  maxTurnsPerTask: number;
  maxAutoRetries: number;
  /** Tasks added on the supervisor's own initiative, against their cap. */
  addedTasks: number;
  maxAddedTasks: number;
}

export interface PlanEvent {
  id: number;
  at: number;
  kind: string;
  actor: string;
  detail: Record<string, unknown>;
}

export interface PlanView extends PlanSummary {
  goal: string;
  contract: string;
  pausedBy?: string;
  supervisor: SupervisorUsage;
  questions: PlanQuestion[];
  warnings: string[];
  tasks: PlanTaskView[];
  events: PlanEvent[];
  /** Written once the plan completed or was cancelled. */
  report?: PlanReport;
}

/** Outcome of an enqueue or cancel request. */
export type PlanActionResult =
  | { ok: true; status: PlanStatus; message: string }
  | { ok: false; error: string };

const STATUSES: readonly string[] = ["draft", "active", "completed", "cancelled"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function postPlanAction(
  planId: string,
  action: "enqueue" | "cancel",
  describe: (body: Record<string, unknown>) => string,
): Promise<PlanActionResult> {
  let response: Response;
  try {
    response = await fetch(`${planUrl(planId)}/${action}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  const body: unknown = await response.json().catch(() => null);
  const record = isRecord(body) ? body : {};
  const status = typeof record.status === "string" ? record.status : "";
  if (response.ok && STATUSES.includes(status)) {
    return { ok: true, status: status as PlanStatus, message: describe(record) };
  }
  const error = typeof record.error === "string" ? record.error : `HTTP ${response.status}`;
  return { ok: false, error };
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/** Outcome of pausing, resuming, or answering. */
export type PlanControlResult = { ok: true } | { ok: false; error: string };

async function postControl(path: string, body: unknown): Promise<PlanControlResult> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  if (response.ok) return { ok: true };
  const parsed: unknown = await response.json().catch(() => null);
  const error = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : "";
  return { ok: false, error: error || `HTTP ${response.status}` };
}

/** Pause the plan's supervisor: no retries and no turns until resumed. */
export function pausePlan(planId: string): Promise<PlanControlResult> {
  return postControl(`${planUrl(planId)}/pause`, {});
}

/** Resume the plan's supervisor. */
export function resumePlan(planId: string): Promise<PlanControlResult> {
  return postControl(`${planUrl(planId)}/resume`, {});
}

/** Answer a question; the supervisor's next turn starts right away. */
export function answerQuestion(
  planId: string,
  questionId: number,
  answer: string,
): Promise<PlanControlResult> {
  return postControl(`${planUrl(planId)}/questions/${questionId}/answer`, { answer });
}

/** Close a question without answering it; no supervisor turn runs for it. */
export function dismissQuestion(planId: string, questionId: number): Promise<PlanControlResult> {
  return postControl(`${planUrl(planId)}/questions/${questionId}/dismiss`, {});
}

/** `answeredBy` of a dismissed question is this prefix followed by who dismissed it. */
const DISMISSED_BY_PREFIX = "dismissed:";

/** How a closed question was closed, for display (`answered by …`, `dismissed by …`). */
export function closedByLabel(question: Pick<PlanQuestion, "answeredBy">): string {
  const by = question.answeredBy;
  if (by?.startsWith(DISMISSED_BY_PREFIX))
    return `dismissed by ${by.slice(DISMISSED_BY_PREFIX.length)}`;
  return `answered by ${by ?? "a person"}`;
}

/** Instruct the plan's supervisor; its next turn handles it. */
export function instructSupervisor(planId: string, message: string): Promise<PlanControlResult> {
  return postControl(`${planUrl(planId)}/instruct`, { message });
}

/** Enqueue a draft plan: every task is queued, or none. Safe to repeat. */
export function enqueuePlan(planId: string): Promise<PlanActionResult> {
  return postPlanAction(planId, "enqueue", (body) => {
    const tasks = count(body.tasks);
    const noun = tasks === 1 ? "task" : "tasks";
    return body.alreadyEnqueued === true
      ? `Already enqueued (${tasks} ${noun})`
      : `Enqueued ${tasks} ${noun}`;
  });
}

/** Cancel a plan: pending tasks are withdrawn, running ones keep going. */
export function cancelPlan(planId: string): Promise<PlanActionResult> {
  return postPlanAction(planId, "cancel", (body) => {
    const cancelled = count(body.cancelled);
    const running = count(body.running);
    return running > 0
      ? `Cancelled ${cancelled} pending, ${running} still running`
      : `Cancelled ${cancelled} pending`;
  });
}

/** The tasks a card or page lists, as far as the outline needs them. */
export interface OutlineTask {
  localId: string;
  dependsOn: string[];
}

/** One line of the dependency outline. */
export interface OutlineEntry<T extends OutlineTask> {
  task: T;
  /** Length of the longest dependency chain above the task; 0 for a root. */
  depth: number;
}

/**
 * The tasks as an indented list: each task follows the tasks it depends on,
 * indented by how deep its longest dependency chain is. Unknown ids and cycles
 * are ignored, so a malformed plan still renders.
 */
export function dependencyOutline<T extends OutlineTask>(tasks: readonly T[]): OutlineEntry<T>[] {
  const byId = new Map(tasks.map((task) => [task.localId, task]));
  const depths = new Map<string, number>();
  const depthOf = (task: T, path: Set<string>): number => {
    const known = depths.get(task.localId);
    if (known !== undefined) return known;
    path.add(task.localId);
    let depth = 0;
    for (const id of task.dependsOn) {
      const dep = byId.get(id);
      if (dep && !path.has(id)) depth = Math.max(depth, depthOf(dep, path) + 1);
    }
    path.delete(task.localId);
    depths.set(task.localId, depth);
    return depth;
  };
  const entries = tasks.map((task) => ({ task, depth: depthOf(task, new Set()) }));
  // Depth-first from each task in proposal order, dependencies before dependents.
  const placed = new Set<string>();
  const ordered: OutlineEntry<T>[] = [];
  const place = (entry: OutlineEntry<T>, path: Set<string>): void => {
    if (placed.has(entry.task.localId) || path.has(entry.task.localId)) return;
    path.add(entry.task.localId);
    for (const id of entry.task.dependsOn) {
      const dep = entries.find((candidate) => candidate.task.localId === id);
      if (dep) place(dep, path);
    }
    path.delete(entry.task.localId);
    placed.add(entry.task.localId);
    ordered.push(entry);
  };
  for (const entry of entries) place(entry, new Set());
  return ordered;
}
