/**
 * Edit a still-pending ad-hoc task (`devintern worker task update` and
 * `PATCH /api/tasks/:key`).
 *
 * An operator often needs to correct a dispatched task instead of cancelling it
 * and re-queueing under a new key: add a missing dependency, reword the brief,
 * or pin a different harness. The durable row is the source of truth, so the
 * edit is a guarded compare-and-set in {@link InjectedTaskStore.updatePending};
 * this module only validates the requested changes and refreshes the derived
 * dependency verdict and markdown prompt.
 *
 * Validation mirrors `devintern worker add`: `--after` keys must name an
 * ad-hoc task in the workspace (any repo), the graph must stay acyclic, a body is capped at the same size,
 * and a harness/model/effort pin is checked against the harness registry.
 */

import { cancelTaskStep, errorDetails, resumeTaskStep, showTaskStep } from "../cli/error-codes";
import type { ErrorDetails, StepContext } from "../cli/error-codes";
import {
  AGENT_EFFORTS,
  getHarness,
  isAgentEffort,
  listHarnesses,
  parseAgentEffort,
} from "@devintern/agent-harness";
import { dirname } from "path";

import type { AgentSelection } from "../agent/selection";
import { evaluateDependencyGate, findDependencyCycle } from "../dependencies/gate";
import type { DependencyMode } from "../dependencies/gate";
import { injectedAttachmentsDir } from "../state/injected-task-files";
import type {
  InjectedTask,
  InjectedTaskStore,
  InjectedTaskUpdateOutcome,
} from "../state/injected-tasks";
import { extractDependsOn } from "../utils/general";
import {
  crossRepoDependencyError,
  dependencySupportError,
  MAX_INJECTED_BODY_CHARS,
  rewriteInjectedTaskFile,
  writeTaskAttachments,
} from "./injected-enqueue";

/** Upper bound on one dependency key (matches the dashboard request parser). */
const MAX_DEPENDENCY_KEY_CHARS = 200;

/** Upper bound on a model identifier (matches `POST /api/tasks`). */
const MAX_MODEL_CHARS = 200;

/** Same grammar the task-description `Model:` preference accepts. */
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@#-]*$/;

/** Raw fields an edit may change; undefined means "leave unchanged". */
export interface InjectedTaskEditFields {
  title?: string;
  body?: string;
  /** Keys to add to the dependency list. */
  addAfter?: string[];
  /** Keys to remove from the dependency list. */
  removeAfter?: string[];
  /** Drop every dependency (combined with `addAfter` by applying this first). */
  clearAfter?: boolean;
  dependencyMode?: DependencyMode;
  agent?: AgentSelection;
}

/** A validated edit ready to be applied. */
export interface ResolvedInjectedTaskEdit {
  title?: string;
  body?: string;
  dependsOn?: string[];
  dependencyMode?: DependencyMode;
  agent?: AgentSelection;
  /** Body `Depends on:` keys ignored because no ad-hoc task has them. */
  ignoredDependencies: string[];
  /** Non-fatal note the caller should surface (a mode with no dependency). */
  warning?: string;
}

/** Workspace-level facts that constrain an edit but are not edit fields. */
export interface InjectedTaskEditOptions {
  /** Set in automations-only mode: adding a dependency is refused with this reason. */
  dependenciesUnsupported?: string;
  /** Repos whose PR merges cannot be observed; a cross-repo dependency on one is refused. */
  mergeUnobservable?: ReadonlyMap<string, string>;
}

export type EditResolution =
  | { ok: true; edit: ResolvedInjectedTaskEdit }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate `harness` / `model` / `effort` from a CLI- or API-shaped object.
 *
 * @param raw - Source object with optional fields
 * @param error - Error sink
 */
export function parseAgentEdit(
  raw: Record<string, unknown>,
  error: (message: string) => void,
): AgentSelection | undefined | false {
  const read = (field: string): string | undefined | false => {
    const value = raw[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
      error(`${field} must be a string.`);
      return false;
    }
    const trimmed = value.trim();
    return trimmed || undefined;
  };
  const harness = read("harness");
  if (harness === false) return false;
  const model = read("model");
  if (model === false) return false;
  const effort = read("effort");
  if (effort === false) return false;
  const selection: AgentSelection = {};
  if (harness) {
    const known = getHarness(harness) ?? getHarness(harness.toLowerCase());
    if (!known) {
      error(
        `Unknown harness "${harness}"; available harnesses: ${listHarnesses()
          .map((entry) => entry.name)
          .join(", ")}.`,
      );
      return false;
    }
    selection.harness = known.name;
  }
  if (model) {
    if (model.length > MAX_MODEL_CHARS || !MODEL_PATTERN.test(model)) {
      error("--model must be a single model name or identifier, without spaces.");
      return false;
    }
    selection.model = model;
  }
  if (effort) {
    if (!isAgentEffort(effort.toLowerCase())) {
      error(`--effort must be one of ${AGENT_EFFORTS.join(", ")}.`);
      return false;
    }
    selection.effort = parseAgentEffort(effort.toLowerCase());
  }
  return Object.keys(selection).length > 0 ? selection : undefined;
}

/** Recompute the dependency list and verdict for an edit. */
function resolveDependencies(
  store: InjectedTaskStore,
  task: InjectedTask,
  input: {
    additions: readonly string[];
    removals: readonly string[];
    clear: boolean;
    body: string | undefined;
    mode: DependencyMode | undefined;
    dependenciesUnsupported: string | undefined;
    mergeUnobservable: ReadonlyMap<string, string> | undefined;
  },
): EditResolution {
  const { additions, removals, clear, body, mode, dependenciesUnsupported } = input;
  const removed = new Set(removals.map((key) => key.trim()).filter(Boolean));
  for (const key of removed) {
    if (key.length > MAX_DEPENDENCY_KEY_CHARS) {
      return { ok: false, error: `dependency key "${key}" is too long.` };
    }
  }
  if (clear && removals.length > 0) {
    return { ok: false, error: "--clear-after cannot be combined with --remove-after." };
  }
  if (additions.some((key) => key.trim() === task.taskKey) || removed.has(task.taskKey)) {
    return { ok: false, error: "a task cannot depend on itself." };
  }
  const after = additions.map((key) => key.trim()).filter(Boolean);
  if (after.some((key) => key.length > MAX_DEPENDENCY_KEY_CHARS)) {
    return { ok: false, error: "a dependency key is too long." };
  }
  const base = clear ? [] : task.dependsOn.filter((key) => !removed.has(key));
  const explicit = [...new Set([...base, ...after])];
  // A body-derived `Depends on:` line is context when it names no ad-hoc task,
  // exactly like `worker add`; an explicit key must resolve.
  const bodyKeys = body !== undefined ? extractDependsOn(body) : [];
  const repos = store.reposByTaskKey([...new Set([...explicit, ...bodyKeys])]);
  const unknown = explicit.filter((key) => !repos.has(key));
  if (unknown.length > 0) {
    return {
      ok: false,
      error:
        `unknown dependency ${unknown.join(", ")}: no ad-hoc task with that key in this workspace ` +
        "(check `devintern worker queue`)",
    };
  }
  const ignored = bodyKeys.filter((key) => !repos.has(key) && key !== task.taskKey);
  const dependsOn = [
    ...new Set([...explicit, ...bodyKeys.filter((key) => repos.has(key) && key !== task.taskKey)]),
  ];
  const cycle = findDependencyCycle(task.taskKey, dependsOn, (key) => store.dependenciesOf(key));
  if (cycle) return { ok: false, error: `dependency cycle: ${cycle.join(" → ")}` };
  const unsupported = dependencySupportError(dependsOn, dependenciesUnsupported);
  if (unsupported) return { ok: false, error: unsupported };
  const crossRepo = crossRepoDependencyError(store, task.repo, dependsOn, input.mergeUnobservable);
  if (crossRepo) return { ok: false, error: crossRepo };
  return {
    ok: true,
    edit: {
      ...(body !== undefined ? { body } : {}),
      dependsOn,
      ...(dependsOn.length > 0 ? { dependencyMode: mode ?? task.dependencyMode ?? "merged" } : {}),
      ignoredDependencies: ignored,
    },
  };
}

/**
 * Validate an edit against the row it targets.
 *
 * @param store - Writable injected-task store
 * @param task - The pending row being edited
 * @param fields - Requested changes
 */
export function resolveInjectedTaskEdit(
  store: InjectedTaskStore,
  task: InjectedTask,
  fields: InjectedTaskEditFields,
  options: InjectedTaskEditOptions = {},
): EditResolution {
  const title = fields.title?.trim();
  if (fields.title !== undefined && !title) {
    return { ok: false, error: "--title cannot be empty." };
  }
  if (fields.body !== undefined && fields.body.length > MAX_INJECTED_BODY_CHARS) {
    return {
      ok: false,
      error:
        `Body is too large (${fields.body.length} chars; maximum ${MAX_INJECTED_BODY_CHARS}). ` +
        "Move long context into the repo or link it from the title.",
    };
  }
  const dependencies = resolveDependencies(store, task, {
    additions: fields.addAfter ?? [],
    removals: fields.removeAfter ?? [],
    clear: fields.clearAfter === true,
    body: fields.body,
    mode: fields.dependencyMode,
    dependenciesUnsupported: options.dependenciesUnsupported,
    mergeUnobservable: options.mergeUnobservable,
  });
  if (!dependencies.ok) return dependencies;
  const dependent = (dependencies.edit.dependsOn ?? task.dependsOn).length > 0;
  // `worker add` warns instead of failing when a mode is set without a
  // dependency; mirror that so changing the mode keeps working.
  const warning =
    fields.dependencyMode !== undefined && !dependent
      ? `${fields.dependencyMode === "stacked" ? "--stack" : "--wait-merge"} has no effect ` +
        "without a dependency."
      : undefined;
  return {
    ok: true,
    edit: {
      ...(title !== undefined ? { title } : {}),
      ...dependencies.edit,
      ...(fields.agent ? { agent: fields.agent } : {}),
      ...(warning ? { warning } : {}),
    },
  };
}

/** Code and next steps of an edit that was not saved. */
export function updateFailureDetails(
  outcome: Exclude<InjectedTaskUpdateOutcome, "updated">,
  taskKey: string,
  steps: StepContext,
): ErrorDetails {
  switch (outcome) {
    case "not_found":
      return errorDetails("not_found", steps);
    case "changed":
      return errorDetails("conflict", steps, { taskKey });
    case "claimed_elsewhere":
      return errorDetails("not_pending", steps, {
        nextSteps: [cancelTaskStep(steps, taskKey), showTaskStep(steps, taskKey)],
      });
    case "already_finished":
      return errorDetails("not_pending", steps, {
        nextSteps: [resumeTaskStep(steps, taskKey), showTaskStep(steps, taskKey)],
      });
  }
}

/** Outcome of applying an edit, shared by the CLI and the dashboard API. */
export interface InjectedTaskUpdateReport {
  taskKey: string;
  outcome: InjectedTaskUpdateOutcome;
  message: string;
  /** Non-fatal note (a dependency mode set without a dependency). */
  warning?: string;
  task?: InjectedTask;
}

function describeOutcome(
  taskKey: string,
  outcome: InjectedTaskUpdateOutcome,
  task: InjectedTask | undefined,
): string {
  switch (outcome) {
    case "not_found":
      return `${taskKey} not found: no ad-hoc task with that key in this workspace`;
    case "claimed_elsewhere":
      return `${taskKey} was claimed by the worker while it was being edited; no changes were saved`;
    case "changed":
      return (
        `${taskKey} changed while it was being edited (now at edit ${task?.editCount ?? 0}); ` +
        "no changes were saved. Reload the task and retry"
      );
    case "already_finished":
      return `${taskKey} already finished (${task?.status ?? "settled"}); only pending tasks can be edited`;
    case "updated":
      return `Updated ${taskKey} (edited ${task?.editCount ?? 0} time${task?.editCount === 1 ? "" : "s"})`;
  }
}

/**
 * Apply a validated edit, re-evaluate the dependency verdict, and rewrite the
 * task's markdown prompt from the updated row.
 *
 * The row is read, validated (including the dependency-cycle check over every
 * other row), and written in one IMMEDIATE transaction, so two concurrent
 * edits can neither overwrite each other nor each add half of a cycle.
 * `expectedEditCount` (the revision a caller's form was loaded at) turns a
 * stale edit into `changed` instead of silently replacing a newer one.
 *
 * @param store - Writable injected-task store
 * @param taskKey - Ad-hoc key
 * @param fields - Requested changes
 * @param options - Audit actor and clock
 */
export function updateInjectedTask(
  store: InjectedTaskStore,
  taskKey: string,
  fields: InjectedTaskEditFields,
  options: {
    actor: string;
    now?: number;
    dependenciesUnsupported?: string;
    mergeUnobservable?: ReadonlyMap<string, string>;
    expectedEditCount?: number;
  },
): InjectedTaskUpdateReport {
  const report = store.immediateTransaction(() => applyEdit(store, taskKey, fields, options));
  if (report.outcome === "updated" && report.task) {
    try {
      rewriteInjectedTaskFile(report.task, report.task.body);
    } catch {
      // A missing/unwritable prompt file must not discard the accepted row edit;
      // the row is the durable source and the next claim rewrites it.
    }
  }
  return report;
}

/**
 * A replacement body with the task's files, as at enqueue: new chat uploads it
 * names are copied, and files already attached stay listed.
 */
function attachedBody(task: InjectedTask, body: string): string {
  // Prompts live in `<workspace>/injected/` (see `injectedTasksDir`).
  const workspaceDir = dirname(dirname(task.taskFile));
  return writeTaskAttachments(workspaceDir, injectedAttachmentsDir(task.taskFile), { body });
}

/** Validate and write one edit (runs inside the caller's transaction). */
function applyEdit(
  store: InjectedTaskStore,
  taskKey: string,
  fields: InjectedTaskEditFields,
  options: Parameters<typeof updateInjectedTask>[3],
): InjectedTaskUpdateReport {
  const report = (outcome: InjectedTaskUpdateOutcome, task: InjectedTask | undefined) => ({
    taskKey,
    outcome,
    message: describeOutcome(taskKey, outcome, task),
    ...(task ? { task } : {}),
  });
  const task = store.getByTaskKey(taskKey);
  if (!task) return report("not_found", undefined);
  if (task.status !== "pending") {
    return report(task.status === "running" ? "claimed_elsewhere" : "already_finished", task);
  }
  if (options.expectedEditCount !== undefined && task.editCount !== options.expectedEditCount) {
    return report("changed", task);
  }
  const resolved = resolveInjectedTaskEdit(store, task, fields, {
    dependenciesUnsupported: options.dependenciesUnsupported,
    mergeUnobservable: options.mergeUnobservable,
  });
  if (!resolved.ok) throw new InjectedTaskEditError(resolved.error);
  const edit = resolved.edit;
  // Re-evaluate immediately so `queue --json` reports the post-edit verdict.
  const dependencyState =
    edit.dependsOn !== undefined ? gateState(store, task.repo, edit) : undefined;
  const result = store.updatePending(taskKey, {
    ...edit,
    ...(edit.body !== undefined ? { body: attachedBody(task, edit.body) } : {}),
    ...(dependencyState !== null && dependencyState !== undefined
      ? {
          dependencyState: dependencyState.state,
          dependencyReason: dependencyState.reason,
        }
      : edit.dependsOn !== undefined
        ? { dependencyState: null }
        : {}),
    actor: options.actor,
    expectedEditCount: task.editCount,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  return {
    ...report(result.outcome, result.task),
    ...(edit.warning ? { warning: edit.warning } : {}),
  };
}

/** A rejected edit (invalid field, dependency, or pinned agent). */
export class InjectedTaskEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InjectedTaskEditError";
  }
}

function gateState(
  store: InjectedTaskStore,
  repo: string,
  edit: ResolvedInjectedTaskEdit,
): { state: "waiting" | "blocked"; reason: string } | null {
  if (!edit.dependsOn || edit.dependsOn.length === 0) return null;
  const decision = evaluateDependencyGate(
    edit.dependencyMode ?? "merged",
    store.dependencyFacts(edit.dependsOn, repo),
  );
  return decision.kind === "ready" ? null : { state: decision.kind, reason: decision.reason };
}

/**
 * The optional `expectedEditCount` of a dashboard patch: the edit revision
 * the form was loaded at. `undefined` when absent, `null` when malformed.
 */
export function parseExpectedEditCount(raw: unknown): number | undefined | null {
  if (!isRecord(raw) || raw.expectedEditCount === undefined || raw.expectedEditCount === null) {
    return undefined;
  }
  const value = raw.expectedEditCount;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/** Validate a dashboard-shaped patch object into edit fields. */
export function parseDashboardTaskPatch(
  raw: unknown,
):
  | { ok: true; fields: InjectedTaskEditFields & { bodyFile?: never } }
  | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "request body must be a JSON object" };
  const fields: InjectedTaskEditFields = {};
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== "string") return { ok: false, error: "title must be a string" };
    fields.title = raw.title;
  }
  if (raw.body !== undefined && raw.body !== null) {
    if (typeof raw.body !== "string") return { ok: false, error: "body must be a string" };
    fields.body = raw.body;
  }
  const readKeys = (field: "after" | "removeAfter"): string[] | undefined => {
    const value = raw[field];
    if (value === undefined || value === null) return undefined;
    if (
      !Array.isArray(value) ||
      value.some(
        (key) => typeof key !== "string" || !key.trim() || key.length > MAX_DEPENDENCY_KEY_CHARS,
      )
    ) {
      throw new InjectedTaskEditError(`${field} must be a list of task keys`);
    }
    return (value as string[]).map((key) => key.trim());
  };
  try {
    const after = readKeys("after");
    if (after) fields.addAfter = after;
    const removeAfter = readKeys("removeAfter");
    if (removeAfter) fields.removeAfter = removeAfter;
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  if (raw.clearAfter === true) fields.clearAfter = true;
  if (raw.dependencyMode !== undefined && raw.dependencyMode !== null) {
    if (raw.dependencyMode !== "merged" && raw.dependencyMode !== "stacked") {
      return { ok: false, error: 'dependencyMode must be "stacked" or "merged"' };
    }
    fields.dependencyMode = raw.dependencyMode;
  }
  const agentError: string[] = [];
  const agent = parseAgentEdit(raw, (message) => agentError.push(message));
  if (agent === false) return { ok: false, error: agentError[0] ?? "invalid agent fields" };
  if (agent) fields.agent = agent;
  return { ok: true, fields };
}
