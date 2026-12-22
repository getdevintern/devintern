/**
 * Queued-work items for jobs waiting in the worker's in-process supervisor:
 * PR jobs, claimed tasks it has not admitted, and the daily-cap reason of a
 * waiting automation.
 */

import { isMarkdownFilePath } from "@devintern/task-trackers";
import { basename } from "path";

import type { JobKind, QueuedJobSnapshot, QueuedJobWaitReason } from "../worker/supervisor";
import { INJECTED_TASK_SOURCE } from "../workspace/injected-acquirer";
import type { QueuedWorkItem } from "./queued-work";

const PR_JOB_TITLES: Partial<Record<JobKind, string>> = {
  review: "Review feedback",
  conflict: "Conflict resolution",
  ci_fix: "CI fix",
  auto_merge: "Auto-merge check",
};

/** Human wait reason for a queued PR job or held task. */
export function prJobWaitMessage(waitingOn: QueuedJobWaitReason): string {
  switch (waitingOn) {
    case "exclusive":
      return "Waiting for another job on this pull request to finish";
    case "repo":
      return "Waiting for a free slot on this repository (max_concurrency_per_repo)";
    case "global":
      return "Waiting for a free worker slot (max_concurrency)";
    case "memory":
      return "Waiting for the host to have enough free memory";
    case "disk":
      return "Waiting for free disk space";
    case "daily-cap":
      return "Waiting for the daily cap to reset at local midnight (max_runs_per_day / max_agent_minutes_per_day)";
  }
}

/**
 * Map a supervisor job still waiting to start to a queued item when it is PR
 * work (a `pr_worktree` job, or any job held back by an exclusive key);
 * `null` for anything else: held tasks are listed by {@link withHeldTasks}
 * and an automation has its own activity row.
 */
export function supervisorJobToQueuedItem(job: QueuedJobSnapshot): QueuedWorkItem | null {
  if (job.checkoutClass !== "pr_worktree" && job.exclusiveKey === undefined) return null;
  const what = PR_JOB_TITLES[job.kind] ?? job.kind.replaceAll("_", " ");
  const target = job.label ?? job.exclusiveKey;
  const prNumber = target ? Number(/[#!](\d+)$/.exec(target)?.[1]) : Number.NaN;
  return {
    id: `pr-job:${job.id}`,
    kind: "pr-job",
    title: target ? `${what} on ${target}` : what,
    repo: job.repo,
    actor: job.source,
    createdAt: job.enqueuedAt,
    ...(Number.isFinite(prNumber) ? { prNumber } : {}),
    message: prJobWaitMessage(job.waitingOn),
    jobKind: job.kind,
    waitingOn: job.waitingOn,
    ...(job.blockReason !== undefined ? { blockReason: job.blockReason } : {}),
  };
}

/**
 * A waiting automation whose supervisor job is held by the daily cap says so,
 * instead of the scheduler's generic "waiting for a free worker slot".
 */
export function withSupervisorDailyCap(
  item: QueuedWorkItem,
  jobs: readonly QueuedJobSnapshot[],
): QueuedWorkItem {
  const job = jobs.find((queued) => queued.source === `automation:${item.automationId}`);
  if (job?.waitingOn !== "daily-cap") return item;
  return {
    ...item,
    message: prJobWaitMessage(job.waitingOn),
    waitingOn: job.waitingOn,
    ...(job.blockReason !== undefined ? { blockReason: job.blockReason } : {}),
  };
}

/** Queued item of a held task that has no ad-hoc row (a polled ticket or a retry). */
function heldJobToQueuedItem(job: QueuedJobSnapshot, label: string): QueuedWorkItem {
  // Error-monitor runs are keyed by their task file.
  const key = isMarkdownFilePath(label) ? basename(label, ".md") : label;
  const kind = job.source === "retry" ? "retry" : "tracker";
  return {
    id: `${kind}:${job.id}`,
    kind,
    title: key,
    taskKey: key,
    repo: job.repo,
    actor: job.source,
    createdAt: job.enqueuedAt,
  };
}

/**
 * List every claimed task the supervisor still holds, with why it waits. An
 * ad-hoc task is shown as its pending row was; a task already listed (a
 * cancelling row) gains the reason instead of a second row.
 *
 * @param listClaimed - The queued items of the claimed ad-hoc rows; may throw
 * @returns The items, and how many of the held tasks no other count includes
 */
export function withHeldTasks(
  items: QueuedWorkItem[],
  jobs: readonly QueuedJobSnapshot[],
  listClaimed: () => QueuedWorkItem[],
): { items: QueuedWorkItem[]; uncounted: number } {
  const held = jobs.filter((job) => job.kind === "task" && job.label !== undefined);
  if (held.length === 0) return { items, uncounted: 0 };
  let claimed: QueuedWorkItem[] = [];
  try {
    claimed = listClaimed();
  } catch {
    // Missing DB or table: list the job from what the supervisor knows.
  }
  const listed = [...items];
  let uncounted = 0;
  for (const job of held) {
    const row =
      job.source === INJECTED_TASK_SOURCE
        ? claimed.find((item) => item.taskKey === job.label)
        : undefined;
    const own = row ?? heldJobToQueuedItem(job, job.label!);
    const index = listed.findIndex(
      (item) =>
        item.waitingOn === undefined &&
        item.taskKey === own.taskKey &&
        (item.repo === undefined || item.repo === own.repo),
    );
    const item = listed[index] ?? own;
    const waiting: QueuedWorkItem = {
      ...item,
      message: prJobWaitMessage(job.waitingOn),
      waitingOn: job.waitingOn,
      ...(job.blockReason !== undefined ? { blockReason: job.blockReason } : {}),
    };
    if (index < 0) listed.push(waiting);
    else listed[index] = waiting;
    // Pending rows and ticket waits are counted already; a cancelling row is not.
    if (index < 0 || item.cancelling) uncounted++;
  }
  return { items: listed, uncounted };
}
