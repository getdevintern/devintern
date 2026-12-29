/**
 * What a plan waits for a person to merge, read from the plan response.
 *
 * The worker's gate names every PR that keeps a task from starting as
 * `<task key> PR #<number>` in the waiting reason (`dependencies/gate.ts` in
 * `@getdevintern/code`), and leaves out one a stacked task can start on. The
 * response's `dependencyMode` cannot tell those apart: it omits a repo's
 * default mode.
 */

import type { PlanTaskView } from "@/lib/plans";

/** The PR number a code host URL ends in. */
export function prNumber(prUrl: string): number | undefined {
  const match = /\/(\d+)\/?(?:[?#].*)?$/.exec(prUrl);
  return match ? Number(match[1]) : undefined;
}

/** "PR #12", or "PR" when the URL carries no number. */
export function prName(prUrl: string): string {
  const number = prNumber(prUrl);
  return number === undefined ? "PR" : `PR #${number}`;
}

/** A piece of a waiting reason; `prUrl` makes it a link. */
export interface ReasonPart {
  text: string;
  prUrl?: string;
}

interface Mention {
  /** The text before this mention. */
  before: string;
  dependency: PlanTaskView;
  number?: number;
  /**
   * The plan task whose PR is named: the mentioned task itself, or the one in its
   * repo with that PR number.
   */
  owner?: PlanTaskView;
}

/**
 * The plan tasks a task's waiting reason names, and the text after the last one.
 * A reason can name a task outside `dependsOn`: the base a stacked dependency
 * merged into, however far back in the stack.
 */
function readReason(
  task: PlanTaskView,
  tasks: readonly PlanTaskView[],
): { mentions: Mention[]; rest: string } {
  const reason = task.waitingReason ?? "";
  const named = new Map<string, PlanTaskView>();
  for (const other of tasks) {
    if (other.taskKey) named.set(other.taskKey, other);
  }
  if (named.size === 0) return { mentions: [], rest: reason };
  // Longest first, so a key never matches the start of a longer one.
  const keys = [...named.keys()]
    .sort((a, b) => b.length - a.length)
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![\\w/-])(${keys.join("|")})(?![\\w-])( PR #(\\d+)(?!\\d))?`, "g");
  const mentions: Mention[] = [];
  let end = 0;
  for (const match of reason.matchAll(pattern)) {
    const dependency = named.get(match[1]!)!;
    const number = match[3] === undefined ? undefined : Number(match[3]);
    const owns = (other: PlanTaskView) =>
      other.repo === dependency.repo &&
      other.result?.prUrl !== undefined &&
      prNumber(other.result.prUrl) === number;
    mentions.push({
      before: reason.slice(end, match.index),
      dependency,
      number,
      owner: number === undefined ? undefined : owns(dependency) ? dependency : tasks.find(owns),
    });
    end = match.index + match[0].length;
  }
  return { mentions, rest: reason.slice(end) };
}

/** The waiting reason with plan-local ids for queue keys, and its PRs as links. */
export function waitingReasonParts(
  task: PlanTaskView,
  tasks: readonly PlanTaskView[],
): ReasonPart[] {
  const { mentions, rest } = readReason(task, tasks);
  const parts: ReasonPart[] = [];
  for (const { before, dependency, number, owner } of mentions) {
    parts.push({ text: before });
    if (number === undefined) {
      parts.push({ text: dependency.localId });
      continue;
    }
    parts.push({ text: `${dependency.localId} ` });
    parts.push({ text: `PR #${number}`, prUrl: owner?.result?.prUrl });
  }
  parts.push({ text: rest });
  return parts.filter((part) => part.text !== "");
}

/** An open PR that keeps tasks of the plan from starting. */
export interface MergeWait {
  prUrl: string;
  /** The task whose PR it is. */
  task: PlanTaskView;
  /** The pending tasks that start after it, in plan order. */
  waiting: PlanTaskView[];
}

/** The open PRs the plan waits on, each once. Blocked tasks do not wait for a merge. */
export function mergeWaits(tasks: readonly PlanTaskView[]): MergeWait[] {
  const waits = new Map<string, MergeWait>();
  for (const task of tasks) {
    if (task.status !== "pending" || task.dependencyState !== "waiting" || task.blockedBy) continue;
    for (const { owner } of readReason(task, tasks).mentions) {
      const { prUrl, prState } = owner?.result ?? {};
      // Like the worker's gate, a PR without a recorded state counts as open.
      if (!owner || !prUrl || prState === "merged" || prState === "closed") continue;
      const wait = waits.get(prUrl) ?? { prUrl, task: owner, waiting: [] };
      if (!wait.waiting.includes(task)) wait.waiting.push(task);
      waits.set(prUrl, wait);
    }
  }
  return [...waits.values()];
}

/** How many distinct PRs of the plan are recorded as open. */
export function openPrCount(tasks: readonly PlanTaskView[]): number {
  const open = tasks.flatMap((task) =>
    task.result?.prState === "open" && task.result.prUrl ? [task.result.prUrl] : [],
  );
  return new Set(open).size;
}
