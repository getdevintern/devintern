/** Task-detail read used by the queue's cancelled rows. */

import { TASKS_URL } from "@/lib/api-create-task";

/** Longest reply the server accepts with a re-queue. */
export const MAX_TASK_MESSAGE_CHARS = 4_000;

/** A reply sent when the task was re-queued. */
export interface TaskMessage {
  actor: string;
  message: string;
  createdAt: number;
  /** Why the attempt it answers stopped, when recorded. */
  stopReason?: string;
}

/** Full task details from `GET /api/tasks/:key`. */
export interface TaskDetails {
  taskKey: string;
  status: string;
  title: string;
  body: string;
  repo: string;
  editCount: number;
  resumable: boolean;
  resumableReason: string;
  dependsOn: Array<{ key: string; state: string }>;
  /** Replies sent with a re-queue, oldest first; absent from an older server. */
  messages?: TaskMessage[];
  runs: Array<{ id: number; status: string; branch?: string; prUrl?: string }>;
  /** Run that delegated the task ("from run #N"). */
  parentRunId?: number;
}

/** Fetch one task's full details. */
export async function fetchTaskDetails(taskKey: string): Promise<TaskDetails | null> {
  try {
    const response = await fetch(`${TASKS_URL}/${encodeURIComponent(taskKey)}`, {
      credentials: "same-origin",
    });
    if (!response.ok) return null;
    return (await response.json()) as TaskDetails;
  } catch {
    return null;
  }
}

/** Re-queue a settled task so the worker resumes its preserved branch. */
export async function resumeTask(taskKey: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskKey)}/resume`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: body?.error ?? `HTTP ${response.status}` };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}
