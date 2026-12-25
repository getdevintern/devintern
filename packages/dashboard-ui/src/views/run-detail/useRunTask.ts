import { useEffect, useState } from "react";

import type { RunDetailResponse } from "@/lib/api";
import { fetchTaskDetails } from "@/lib/api-tasks";
import type { TaskDetails, TaskMessage } from "@/lib/api-tasks";

/**
 * Fetch a local run's ad-hoc task (best-effort): its resumable flag and the
 * replies sent to it. Read again when the retry trail grows, because a
 * re-queue adds a reply and makes the task pending.
 */
export function useRunTask(data: RunDetailResponse | null): {
  resumable?: { reason: string };
  messages?: TaskMessage[];
} {
  const [task, setTask] = useState<TaskDetails | null>(null);
  const key = data?.run.origin === "local" ? data.run.taskKey : undefined;
  const runId = data?.run.id;
  const lastRetryId = data?.retry.audit[0]?.id;
  useEffect(() => {
    if (!key) {
      setTask(null);
      return;
    }
    let active = true;
    void fetchTaskDetails(key).then((details) => {
      if (active) setTask(details);
    });
    return () => {
      active = false;
    };
  }, [key, runId, lastRetryId]);
  return {
    ...(task?.resumable ? { resumable: { reason: task.resumableReason } } : {}),
    messages: task?.messages,
  };
}
