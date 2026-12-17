/** Task-detail read used by the queue's cancelled rows. */

import { TASKS_URL } from "@/lib/api-create-task";
import { errorOf } from "@/lib/parse";
import { parseTaskDetails } from "@/lib/parsers/tasks";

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
    return parseTaskDetails(await response.json());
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
    const body: unknown = await response.json().catch(() => null);
    return { ok: false, error: errorOf(body) ?? `HTTP ${response.status}` };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}
