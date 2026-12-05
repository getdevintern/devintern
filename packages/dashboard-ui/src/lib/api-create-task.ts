/** Ad-hoc task creation: `POST /api/tasks` and its options. */

export const TASKS_URL = "/api/tasks";

/** `POST /api/tasks` body: an ad-hoc task (equivalent of `devintern worker add`). */
export interface CreateTaskInput {
  repo: string;
  /** `[[teams]]` entry whose credentials the run uses; required when the repo is fixed to several. */
  team?: string;
  title: string;
  body: string;
  /** Dedupes a resubmission while the first task is pending/running. */
  idempotencyKey: string;
  /** Pin the run to this harness (no failover); omitted keeps the workspace agent. */
  harness?: string;
  /** Model name or identifier, passed to the harness as written. */
  model?: string;
  /** Reasoning effort, applied when the harness supports it. */
  effort?: string;
  /** Ad-hoc task keys (any repo in the workspace) this task waits on, like `worker add --after`. */
  after?: string[];
  /** `stacked` (`--stack`) or `merged` (`--wait-merge`); omitted uses `[defaults]`. */
  dependencyMode?: "stacked" | "merged";
  /** Files handed to the agent with the task. */
  attachments?: TaskAttachmentInput[];
  /** Run this task follows up on; the task is listed under that run's follow-ups. */
  parentRunId?: number;
  /** Suggestion of {@link parentRunId} this task delegates (marked delegated by the server). */
  suggestionId?: string;
}

/** One attached file, base64-encoded for the JSON body. */
export interface TaskAttachmentInput {
  name: string;
  contentBase64: string;
}

export const TASK_OPTIONS_URL = "/api/tasks/options";

/** `GET /api/tasks/options`: choices for the "New task" advanced options. */
export interface TaskOptionsResponse {
  harnesses: Array<{
    name: string;
    displayName: string;
    installed: boolean;
    supportsEffort: boolean;
  }>;
  defaultHarness: string;
  efforts: string[];
  limits: {
    maxAttachments: number;
    maxAttachmentBytes: number;
    maxAttachmentsTotalBytes: number;
  };
}

/** `POST /api/tasks` success body (same shape as `worker add --json`). */
export interface CreatedTask {
  id: number;
  taskKey: string;
  repo: string;
  status: string;
  deduplicated: boolean;
}

export type CreateTaskResult = { ok: true; task: CreatedTask } | { ok: false; error: string };

/** Parse the `POST /api/tasks` success body, or null when it has the wrong shape. */
export function parseCreatedTask(value: unknown): CreatedTask | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "number" ||
    typeof record.taskKey !== "string" ||
    typeof record.repo !== "string" ||
    typeof record.status !== "string" ||
    typeof record.deduplicated !== "boolean"
  ) {
    return null;
  }
  return {
    id: record.id,
    taskKey: record.taskKey,
    repo: record.repo,
    status: record.status,
    deduplicated: record.deduplicated,
  };
}

/**
 * Enqueue an ad-hoc task for the workspace worker. Same-origin JSON POST, so
 * it passes the dashboard's Origin/Content-Type guard on write requests.
 */
export async function createTask(input: CreateTaskInput): Promise<CreateTaskResult> {
  let response: Response;
  try {
    response = await fetch(TASKS_URL, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : `HTTP ${response.status}`;
    return { ok: false, error };
  }
  const task = parseCreatedTask(body);
  return task ? { ok: true, task } : { ok: false, error: "unexpected response from the server" };
}
