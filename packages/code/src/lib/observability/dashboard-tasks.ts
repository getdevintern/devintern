/**
 * `POST /api/tasks` — enqueue an ad-hoc task from the dashboard, the HTTP
 * equivalent of `devintern worker add`.
 *
 * The request body is parsed into a {@link DashboardTaskRequest} at the
 * boundary, the target repo is checked against the workspace's `[[repos]]`,
 * and the shared {@link enqueueInjectedTask} writes the markdown prompt plus
 * the durable `injected_tasks` row the workspace worker drains on its next
 * poll. Nothing is spawned here and no worker is started: with no worker
 * running, the task stays queued until one starts.
 *
 * Entitlement is not re-checked per request: both the standalone
 * `devintern dashboard` and the worker-embedded server enforce the same
 * automation license at startup, and the worker re-checks before running.
 */

import {
  AGENT_EFFORTS,
  getHarness,
  isAgentEffort,
  isHarnessInstalled,
  listHarnesses,
} from "@devintern/agent-harness";
import type { AgentEffort } from "@devintern/agent-harness";

import type { AgentSelection } from "../agent/selection";
import { primaryHarnessName } from "../agent/selection";
import { isDependencyMode, resolveDependencyMode } from "../dependencies/gate";
import type { DependencyMode } from "../dependencies/gate";
import { resolveCredentialTeam } from "../workspace/config";
import { injectedDependenciesUnsupported } from "../workspace/worker-mode";
import {
  enqueueInjectedTask,
  InjectedTaskDependencyError,
  MAX_INJECTED_ATTACHMENT_BYTES,
  MAX_INJECTED_ATTACHMENTS,
  MAX_INJECTED_ATTACHMENTS_TOTAL_BYTES,
  MAX_INJECTED_BODY_CHARS,
} from "../workspace/injected-enqueue";
import type { InjectedAttachment } from "../workspace/injected-enqueue";
import { cancelTaskAction } from "../workspace/cancel-task";
import {
  injectedChildStillRunningMessage,
  interruptedChildStillRunning,
} from "../workspace/injected-recovery";
import type { CancelTaskOutcome } from "../workspace/cancel-task";
import {
  InjectedTaskEditError,
  parseDashboardTaskPatch,
  parseExpectedEditCount,
  updateInjectedTask,
} from "../workspace/task-update";
import type { InjectedTaskUpdateReport } from "../workspace/task-update";
import { collectInjectedTaskDetails } from "../workspace/task-show";
import { repoGitHubSlug } from "../workspace/env";
import { injectedTaskHasRun } from "../workspace/injected-task-runs";
import { workspaceConfigPath } from "../workspace/paths";
import type { ApiResponse, DashboardData } from "./dashboard-api";
import { delegationConflict } from "./dashboard-run-suggestions";
import { markSuggestionDelegated } from "../state/run-suggestions";
import type { StoredRunSuggestion } from "../state/run-suggestions";
import { loadDashboardWorkspaceConfig } from "./dashboard-workspace";

/**
 * Default audit identity for rows enqueued from the dashboard; the server
 * passes the caller's (`dashboard:<login>`, see `dashboardCallerActor`).
 */
export const DASHBOARD_TASK_ACTOR = "local:dashboard";

/** Upper bound on a client-supplied idempotency key. */
const MAX_IDEMPOTENCY_KEY_CHARS = 200;

/** Upper bound on one `after` dependency key and on how many a request names. */
const MAX_DEPENDENCY_KEY_CHARS = 200;
const MAX_DEPENDENCIES = 20;

/** Upper bound on a model identifier. */
const MAX_MODEL_CHARS = 200;

/** Same grammar the task-description `Model:` preference accepts. */
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@#-]*$/;

/** A validated `POST /api/tasks` body. */
export interface DashboardTaskRequest {
  repo: string;
  /** `[[teams]]` entry whose credentials the run uses (like `worker add --team`). */
  team?: string;
  title: string;
  body: string;
  idempotencyKey?: string;
  /** Harness (canonical name), model, and effort for this task's runs. */
  agent?: AgentSelection;
  /** Ad-hoc task keys this task waits on (like `worker add --after`). */
  after?: string[];
  /** `stacked` (`--stack`) or `merged` (`--wait-merge`); default from `[defaults]`. */
  dependencyMode?: DependencyMode;
  /** Files decoded from base64, saved next to the prompt. */
  attachments?: InjectedAttachment[];
  /** Run this task follows up on (recorded as the task's `parent_run_id`). */
  parentRunId?: number;
  /** Suggestion of {@link parentRunId} this task delegates; marked `delegated` once queued. */
  suggestionId?: string;
}

/** `GET /api/tasks/options`: choices for the "New task" advanced options. */
export interface DashboardTaskOptionsResponse {
  harnesses: Array<{
    name: string;
    displayName: string;
    /** CLI found on this machine (as seen by the dashboard process). */
    installed: boolean;
    supportsEffort: boolean;
  }>;
  /** Primary harness of the workspace chain (`AGENT_HARNESS`), the default. */
  defaultHarness: string;
  efforts: readonly AgentEffort[];
  limits: {
    maxAttachments: number;
    maxAttachmentBytes: number;
    maxAttachmentsTotalBytes: number;
  };
}

/**
 * Choices for the "New task" advanced options: every registered harness (with
 * whether its CLI is installed here), the effort levels, and attachment limits.
 */
export function handleTaskOptions(): ApiResponse {
  const defaultHarness = primaryHarnessName(process.env.AGENT_HARNESS);
  const body: DashboardTaskOptionsResponse = {
    harnesses: listHarnesses().map((harness) => ({
      name: harness.name,
      displayName: harness.displayName,
      installed: isHarnessInstalled(harness, {
        includeGlobalCliPath: harness.name === defaultHarness,
      }),
      supportsEffort: harness.supportsEffort === true,
    })),
    defaultHarness,
    efforts: AGENT_EFFORTS,
    limits: {
      maxAttachments: MAX_INJECTED_ATTACHMENTS,
      maxAttachmentBytes: MAX_INJECTED_ATTACHMENT_BYTES,
      maxAttachmentsTotalBytes: MAX_INJECTED_ATTACHMENTS_TOTAL_BYTES,
    },
  };
  return { status: 200, body };
}

/** `POST /api/tasks` success body (same shape as `worker add --json`). */
export interface DashboardTaskResponse {
  id: number;
  taskKey: string;
  repo: string;
  status: string;
  deduplicated: boolean;
  /** The suggestion this task delegated, after it was marked. */
  suggestion?: StoredRunSuggestion;
}

export type ParsedDashboardTaskRequest =
  | { ok: true; request: DashboardTaskRequest }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse an untrusted JSON body into a {@link DashboardTaskRequest}.
 *
 * Repo membership is checked separately against the workspace config.
 *
 * @param raw - Decoded JSON request body
 */
export function parseDashboardTaskRequest(raw: unknown): ParsedDashboardTaskRequest {
  if (!isRecord(raw)) {
    return { ok: false, error: "request body must be a JSON object" };
  }
  const { repo, team, title, body, idempotencyKey } = raw;
  if (typeof repo !== "string" || !repo.trim()) {
    return { ok: false, error: "repo is required" };
  }
  if (typeof title !== "string" || !title.trim()) {
    return { ok: false, error: "title is required and cannot be empty" };
  }
  if (team !== undefined && team !== null && (typeof team !== "string" || !team.trim())) {
    return { ok: false, error: "team must be a non-empty string" };
  }
  if (body !== undefined && typeof body !== "string") {
    return { ok: false, error: "body must be a string" };
  }
  const description = body ?? "";
  if (description.length > MAX_INJECTED_BODY_CHARS) {
    return {
      ok: false,
      error: `body is too large (${description.length} chars; maximum ${MAX_INJECTED_BODY_CHARS})`,
    };
  }
  if (idempotencyKey !== undefined && idempotencyKey !== null) {
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
      return { ok: false, error: "idempotencyKey must be a non-empty string" };
    }
    if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_CHARS) {
      return {
        ok: false,
        error: `idempotencyKey is too long (maximum ${MAX_IDEMPOTENCY_KEY_CHARS} chars)`,
      };
    }
  }
  const agent = parseAgentFields(raw);
  if (!agent.ok) return agent;
  const links = parseLinkFields(raw);
  if (!links.ok) return links;
  const attachments = parseAttachments(raw.attachments);
  if (!attachments.ok) return attachments;
  return {
    ok: true,
    request: {
      repo,
      ...(typeof team === "string" ? { team } : {}),
      title,
      body: description,
      ...(typeof idempotencyKey === "string" ? { idempotencyKey } : {}),
      ...(Object.keys(agent.value).length > 0 ? { agent: agent.value } : {}),
      ...links.value,
      ...(attachments.value.length > 0 ? { attachments: attachments.value } : {}),
    },
  };
}

type LinkFields = { after?: string[]; dependencyMode?: DependencyMode } & {
  parentRunId?: number;
  suggestionId?: string;
};

/** What the task depends on (`after`) and the run it follows up on (`parentRunId`). */
function parseLinkFields(raw: Record<string, unknown>): FieldResult<LinkFields> {
  const dependencies = parseDependencyFields(raw);
  if (!dependencies.ok) return dependencies;
  const lineage = parseLineageFields(raw);
  if (!lineage.ok) return lineage;
  return { ok: true, value: { ...dependencies.value, ...lineage.value } };
}

/** `parentRunId` (a positive run id) and `suggestionId` (needs a parent run). */
function parseLineageFields(
  raw: Record<string, unknown>,
): FieldResult<{ parentRunId?: number; suggestionId?: string }> {
  const { parentRunId, suggestionId } = raw;
  const value: { parentRunId?: number; suggestionId?: string } = {};
  if (parentRunId !== undefined && parentRunId !== null) {
    if (typeof parentRunId !== "number" || !Number.isSafeInteger(parentRunId) || parentRunId <= 0) {
      return { ok: false, error: "parentRunId must be a positive run id" };
    }
    value.parentRunId = parentRunId;
  }
  if (suggestionId !== undefined && suggestionId !== null) {
    if (typeof suggestionId !== "string" || !suggestionId.trim() || suggestionId.length > 50) {
      return { ok: false, error: "suggestionId must be a suggestion id" };
    }
    if (value.parentRunId === undefined) {
      return { ok: false, error: "suggestionId needs parentRunId" };
    }
    value.suggestionId = suggestionId.trim();
  }
  return { ok: true, value };
}

type FieldResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** An optional string field: absent/null/"" reads as unset. */
function optionalString(value: unknown, field: string): FieldResult<string | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "string") return { ok: false, error: `${field} must be a string` };
  return { ok: true, value: value.trim() || undefined };
}

/** `harness`, `model`, `effort`: validated like `[[automations]]` selections. */
function parseAgentFields(raw: Record<string, unknown>): FieldResult<AgentSelection> {
  const harness = optionalString(raw.harness, "harness");
  if (!harness.ok) return harness;
  const model = optionalString(raw.model, "model");
  if (!model.ok) return model;
  const effort = optionalString(raw.effort, "effort");
  if (!effort.ok) return effort;
  const selection: AgentSelection = {};
  if (harness.value) {
    const known = getHarness(harness.value) ?? getHarness(harness.value.toLowerCase());
    if (!known) {
      const available = listHarnesses()
        .map((entry) => entry.name)
        .join(", ");
      return {
        ok: false,
        error: `unknown harness "${harness.value}"; available harnesses: ${available}`,
      };
    }
    selection.harness = known.name;
  }
  if (model.value) {
    if (model.value.length > MAX_MODEL_CHARS || !MODEL_PATTERN.test(model.value)) {
      return {
        ok: false,
        error: "model must be a single model name or identifier, without spaces",
      };
    }
    selection.model = model.value;
  }
  if (effort.value) {
    const normalized = effort.value.toLowerCase();
    if (!isAgentEffort(normalized)) {
      return { ok: false, error: `effort must be one of ${AGENT_EFFORTS.join(", ")}` };
    }
    selection.effort = normalized;
  }
  return { ok: true, value: selection };
}

/** `after` (task keys) and `dependencyMode`, like `--after` / `--stack` / `--wait-merge`. */
function parseDependencyFields(
  raw: Record<string, unknown>,
): FieldResult<{ after?: string[]; dependencyMode?: DependencyMode }> {
  const { after, dependencyMode } = raw;
  const value: { after?: string[]; dependencyMode?: DependencyMode } = {};
  if (after !== undefined && after !== null) {
    if (
      !Array.isArray(after) ||
      after.length > MAX_DEPENDENCIES ||
      after.some(
        (key) => typeof key !== "string" || !key.trim() || key.length > MAX_DEPENDENCY_KEY_CHARS,
      )
    ) {
      return {
        ok: false,
        error: `after must be a list of up to ${MAX_DEPENDENCIES} task keys`,
      };
    }
    const keys = (after as string[]).map((key) => key.trim());
    if (keys.length > 0) value.after = keys;
  }
  if (dependencyMode !== undefined && dependencyMode !== null) {
    if (!isDependencyMode(dependencyMode)) {
      return { ok: false, error: 'dependencyMode must be "stacked" or "merged"' };
    }
    value.dependencyMode = dependencyMode;
  }
  return { ok: true, value };
}

/** `attachments`: `[{ name, contentBase64 }]`, decoded and size-checked. */
function parseAttachments(raw: unknown): FieldResult<InjectedAttachment[]> {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "attachments must be a list" };
  if (raw.length > MAX_INJECTED_ATTACHMENTS) {
    return {
      ok: false,
      error: `too many attachments (${raw.length}; maximum ${MAX_INJECTED_ATTACHMENTS})`,
    };
  }
  const attachments: InjectedAttachment[] = [];
  let total = 0;
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name.trim()) {
      return { ok: false, error: "each attachment needs a non-empty name" };
    }
    const { name, contentBase64 } = entry;
    if (typeof contentBase64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64)) {
      return { ok: false, error: `attachment "${name}" must carry base64 contentBase64` };
    }
    const data = new Uint8Array(Buffer.from(contentBase64, "base64"));
    if (data.byteLength > MAX_INJECTED_ATTACHMENT_BYTES) {
      return {
        ok: false,
        error: `attachment "${name}" is too large (maximum ${formatMegabytes(MAX_INJECTED_ATTACHMENT_BYTES)})`,
      };
    }
    total += data.byteLength;
    if (total > MAX_INJECTED_ATTACHMENTS_TOTAL_BYTES) {
      return {
        ok: false,
        error: `attachments are too large in total (maximum ${formatMegabytes(MAX_INJECTED_ATTACHMENTS_TOTAL_BYTES)})`,
      };
    }
    attachments.push({ name, data });
  }
  return { ok: true, value: attachments };
}

function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** The parent run must exist and the suggestion must be delegable; null when both hold. */
function checkLineage(
  data: DashboardData,
  parentRunId: number | undefined,
  suggestionId: string | undefined,
): ApiResponse | null {
  if (parentRunId === undefined) return null;
  if (!data.getRunDetail(parentRunId)) {
    return { status: 404, body: { error: `run ${parentRunId} not found` } };
  }
  return suggestionId === undefined
    ? null
    : delegationConflict(data.dbPath, parentRunId, suggestionId);
}

/** Mark the suggestion delegated; the task already exists, so a failure here is only logged. */
function markDelegatedSuggestion(
  dbPath: string,
  runId: number,
  suggestionId: string,
  taskKey: string,
  actor: string,
): StoredRunSuggestion | undefined {
  try {
    return markSuggestionDelegated(dbPath, { runId, suggestionId, taskKey, actor }) ?? undefined;
  } catch (error) {
    console.warn(
      `⚠️  Could not mark suggestion ${suggestionId} delegated: ${(error as Error).message}`,
    );
    return undefined;
  }
}

/**
 * Enqueue an ad-hoc task for a workspace repo.
 *
 * Returns 201 for a new task, 200 when an active task with the same
 * idempotency key was reused (`deduplicated: true`), 400 for an invalid body
 * or unknown repo, 409 when the dashboard has no usable workspace, and 500
 * when the prompt file or queue row could not be written.
 *
 * @param data - Dashboard data source (owns the workspace dir and queue store)
 * @param raw - Decoded JSON request body
 */
export function handleCreateTask(
  data: DashboardData,
  raw: unknown,
  actor: string = DASHBOARD_TASK_ACTOR,
): ApiResponse {
  const load = loadDashboardWorkspaceConfig(workspaceConfigPath(data.workspaceDir));
  if (load.status === "missing") {
    return {
      status: 409,
      body: {
        error:
          "ad-hoc tasks need a worker workspace; this dashboard has none. " +
          "Run `devintern worker scaffold` and `devintern worker add-repo` first.",
      },
    };
  }
  if (load.status === "invalid") {
    return { status: 409, body: { error: `workspace config is invalid: ${load.error}` } };
  }
  const repos = load.config.repos.map((repo) => repo.name);
  if (repos.length === 0) {
    return {
      status: 409,
      body: { error: "no repos are configured in workspace.toml; run `devintern worker add-repo`" },
    };
  }

  const parsed = parseDashboardTaskRequest(raw);
  if (!parsed.ok) {
    return { status: 400, body: { error: parsed.error } };
  }
  const { suggestionId, ...request } = parsed.request;
  const lineageProblem = checkLineage(data, request.parentRunId, suggestionId);
  if (lineageProblem) return lineageProblem;
  if (!repos.includes(request.repo)) {
    return {
      status: 400,
      body: { error: `unknown repo "${request.repo}"; valid repos: ${repos.join(", ")}` },
    };
  }

  // Same rule as `worker add`: an explicit team must exist, and a repo fixed
  // to several teams needs one named so the run cannot pick the wrong account.
  const credentials = resolveCredentialTeam(load.config, request.repo, request.team);
  if (!credentials.ok) {
    const hint = credentials.reason === "ambiguous" ? '; set "team" to pick one' : "";
    return { status: 400, body: { error: `${credentials.error}${hint}` } };
  }

  const repoConfig = load.config.repos.find((repo) => repo.name === request.repo);
  try {
    const { task, deduplicated } = enqueueInjectedTask(
      data.getInjectedTaskStore(),
      data.workspaceDir,
      {
        ...request,
        actor,
        dependencyMode: resolveDependencyMode({
          override: request.dependencyMode,
          configured: load.config.defaults.dependencyMode,
          stackMaintained: repoConfig !== undefined && repoGitHubSlug(repoConfig) !== undefined,
        }),
        dependenciesUnsupported: injectedDependenciesUnsupported(load.config),
      },
    );
    const suggestion =
      suggestionId !== undefined && request.parentRunId !== undefined
        ? markDelegatedSuggestion(
            data.dbPath,
            request.parentRunId,
            suggestionId,
            task.taskKey,
            actor,
          )
        : undefined;
    const body: DashboardTaskResponse = {
      id: task.id,
      taskKey: task.taskKey,
      repo: task.repo,
      status: task.status,
      deduplicated,
      ...(suggestion ? { suggestion } : {}),
    };
    return { status: deduplicated ? 200 : 201, body };
  } catch (error) {
    if (error instanceof InjectedTaskDependencyError) {
      return { status: 400, body: { error: error.message } };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not enqueue the task: ${message}` } };
  }
}

/**
 * Re-queue one settled ad-hoc task (`POST /api/tasks/:key/resume`).
 *
 * This is the "Resume" action for a task whose branch still has work: it reuses
 * `requeueSettled` under the same key, so session pickup continues the branch.
 * A running task keeps running; the operator must cancel it first. A task
 * cancelled before its first run has nothing to continue, so it is refused
 * exactly like `worker add --resume` and the dashboard retry action.
 */
export function handleResumeTask(data: DashboardData, rawId: string): ApiResponse {
  let taskKey: string;
  try {
    taskKey = decodeURIComponent(rawId).trim();
  } catch {
    return { status: 400, body: { error: "invalid task id" } };
  }
  if (!taskKey) return { status: 400, body: { error: "task id is required" } };
  try {
    const store = data.getInjectedTaskStore();
    const key = /^[1-9][0-9]*$/.test(taskKey)
      ? (store.getById(Number(taskKey))?.taskKey ?? taskKey)
      : taskKey;
    const task = store.getByTaskKey(key);
    if (!task) return { status: 404, body: { error: `${taskKey} not found` } };
    if (task.status === "pending" || task.status === "running") {
      return {
        status: 409,
        body: { error: `${key} is already ${task.status}; nothing to resume` },
      };
    }
    if (task.status === "cancelled") {
      // A pending cancel left no branch or run to continue. The same rule
      // guards `worker add --resume` and the dashboard's retry action.
      if (!injectedTaskHasRun(data.dbPath, task)) {
        return {
          status: 409,
          body: {
            error: `${key} was cancelled before it ran; enqueue it again instead of resuming`,
          },
        };
      }
    }
    if (interruptedChildStillRunning(task)) {
      return {
        status: 409,
        body: { error: injectedChildStillRunningMessage(key, task.childPid!) },
      };
    }
    const revived = store.requeueSettled(key, { includeCancelled: true });
    if (!revived) {
      return { status: 409, body: { error: `${key} moved on; reload and try again` } };
    }
    return { status: 202, body: { taskKey: key, status: revived.status } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not resume the task: ${message}` } };
  }
}

/** `POST /api/tasks/:id/cancel` body (same shape as `worker cancel --json`). */
export interface DashboardCancelTaskResponse {
  taskKey: string;
  outcome: CancelTaskOutcome;
  message: string;
}

/** Upper bound on a dashboard cancel reason (matches `worker cancel --reason`). */
const MAX_CANCEL_REASON_CHARS = 500;

const CANCEL_STATUS: Record<CancelTaskOutcome, number> = {
  cancelled: 200,
  cancelling: 202,
  already_cancelled: 200,
  already_started: 409,
  already_finished: 409,
  not_running: 409,
  not_found: 404,
};

/**
 * Cancel an ad-hoc task (`POST /api/tasks/:id/cancel`), pending or running.
 *
 * `:id` is the task key (`local-…`) or the numeric queue row id. A running row
 * is stopped through the worker's control mailbox; the response returns 202
 * with `cancelling` when the child is still stopping, and 200 once the row is
 * cancelled. The Origin/Content-Type write guard already ran in the server.
 *
 * @param data - Dashboard data source (owns the writable queue store)
 * @param rawId - Path segment naming the task
 * @param raw - Decoded JSON body (`{ reason?: string }`), or undefined
 */
export async function handleCancelTask(
  data: DashboardData,
  rawId: string,
  raw: unknown,
): Promise<ApiResponse> {
  let id: string;
  try {
    id = decodeURIComponent(rawId).trim();
  } catch {
    return { status: 400, body: { error: "invalid task id" } };
  }
  if (!id) return { status: 400, body: { error: "task id is required" } };
  let reason: string | undefined;
  if (isRecord(raw) && raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== "string") {
      return { status: 400, body: { error: "reason must be a string" } };
    }
    if (raw.reason.length > MAX_CANCEL_REASON_CHARS) {
      return {
        status: 400,
        body: { error: `reason is too long (maximum ${MAX_CANCEL_REASON_CHARS} chars)` },
      };
    }
    reason = raw.reason;
  }
  try {
    const store = data.getInjectedTaskStore();
    const taskKey = /^[1-9][0-9]*$/.test(id) ? (store.getById(Number(id))?.taskKey ?? id) : id;
    const report = await cancelTaskAction({
      store,
      workspaceDir: data.workspaceDir,
      taskKey,
      actor: "dashboard",
      ...(reason ? { reason } : {}),
      wait: true,
      // A dashboard request must answer promptly; a long graceful stop (up to
      // the worker's 30 s kill grace) is reported as 202 `cancelling`.
      waitMs: 5_000,
    });
    const body: DashboardCancelTaskResponse = {
      taskKey: report.taskKey,
      outcome: report.outcome,
      message: report.message,
    };
    return { status: CANCEL_STATUS[report.outcome], body };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not cancel the task: ${message}` } };
  }
}

/** `PATCH /api/tasks/:key` response (same fields as `worker task update --json`). */
export interface DashboardUpdateTaskResponse {
  taskKey: string;
  outcome: string;
  message: string;
  warning?: string;
  editCount?: number;
  dependsOn?: string[];
  dependencyState?: string;
  dependencyReason?: string;
}

/** The `PATCH /api/tasks/:key` 200 body for an accepted edit. */
function updateResponseBody(report: InjectedTaskUpdateReport): DashboardUpdateTaskResponse {
  const task = report.task;
  return {
    taskKey: report.taskKey,
    outcome: report.outcome,
    message: report.message,
    ...(report.warning ? { warning: report.warning } : {}),
    ...(task
      ? {
          editCount: task.editCount,
          ...(task.dependsOn.length > 0
            ? {
                dependsOn: task.dependsOn,
                ...(task.dependencyState ? { dependencyState: task.dependencyState } : {}),
                ...(task.dependencyReason ? { dependencyReason: task.dependencyReason } : {}),
              }
            : {}),
        }
      : {}),
  };
}

/**
 * Edit a pending ad-hoc task (`PATCH /api/tasks/:key`).
 *
 * The body accepts `title`, `body`, `after`, `removeAfter`, `clearAfter`,
 * `dependencyMode`, `harness`, `model`, and `effort` — the same fields as
 * `worker task update` — plus an optional `expectedEditCount` (the revision
 * the form was loaded at). A row the worker claimed meanwhile, or one edited
 * since `expectedEditCount`, returns 409.
 */
export function handleUpdateTask(data: DashboardData, rawId: string, raw: unknown): ApiResponse {
  let taskKey: string;
  try {
    taskKey = decodeURIComponent(rawId).trim();
  } catch {
    return { status: 400, body: { error: "invalid task id" } };
  }
  if (!taskKey) return { status: 400, body: { error: "task id is required" } };
  const parsed = parseDashboardTaskPatch(raw);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  const expectedEditCount = parseExpectedEditCount(raw);
  if (expectedEditCount === null) {
    return { status: 400, body: { error: "expectedEditCount must be a non-negative integer" } };
  }
  try {
    const store = data.getInjectedTaskStore();
    const key = /^[1-9][0-9]*$/.test(taskKey)
      ? (store.getById(Number(taskKey))?.taskKey ?? taskKey)
      : taskKey;
    // Same dependency rule as `worker add`: an automations-only workspace
    // cannot gain a dependency the enqueue path would refuse.
    const loaded = loadDashboardWorkspaceConfig(workspaceConfigPath(data.workspaceDir));
    const dependenciesUnsupported =
      loaded.status === "ok" ? injectedDependenciesUnsupported(loaded.config) : undefined;
    const report = updateInjectedTask(store, key, parsed.fields, {
      actor: DASHBOARD_TASK_ACTOR,
      ...(dependenciesUnsupported !== undefined ? { dependenciesUnsupported } : {}),
      ...(expectedEditCount !== undefined ? { expectedEditCount } : {}),
    });
    if (report.outcome === "not_found") {
      return { status: 404, body: { error: report.message } };
    }
    if (report.outcome !== "updated") {
      return { status: 409, body: { error: report.message, outcome: report.outcome } };
    }
    const body = updateResponseBody(report);
    return { status: 200, body };
  } catch (error) {
    if (error instanceof InjectedTaskEditError) {
      return { status: 400, body: { error: error.message } };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not update the task: ${message}` } };
  }
}

/**
 * Full details of one ad-hoc task (`GET /api/tasks/:key`): the complete body,
 * edit history, dependency states, pinned agent, recent runs, and `resumable`.
 */
export async function handleGetTask(data: DashboardData, rawId: string): Promise<ApiResponse> {
  let taskKey: string;
  try {
    taskKey = decodeURIComponent(rawId).trim();
  } catch {
    return { status: 400, body: { error: "invalid task id" } };
  }
  if (!taskKey) return { status: 400, body: { error: "task id is required" } };
  try {
    const store = data.getInjectedTaskReadStore();
    const key = /^[1-9][0-9]*$/.test(taskKey)
      ? (store.getById(Number(taskKey))?.taskKey ?? taskKey)
      : taskKey;
    const details = await collectInjectedTaskDetails(store, data.workspaceDir, key);
    if (!details) return { status: 404, body: { error: `${taskKey} not found` } };
    return { status: 200, body: details };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not read the task: ${message}` } };
  }
}
