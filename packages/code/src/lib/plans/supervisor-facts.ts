/**
 * Recorded facts the supervisor reads about a task: its latest run (for the
 * rules) and a short log excerpt (for a supervisor turn). Best-effort: a
 * missing run history or log reads as nothing.
 */

import {
  harnessLogsDir,
  listHarnessLogs,
  readHarnessLogContent,
} from "../observability/harness-logs";
import { classifyDependency } from "../dependencies/gate";
import type { InjectedTask, InjectedTaskStore } from "../state/injected-tasks";
import { RunStore } from "../state/run-recorder";
import type { RunRecord } from "../state/run-recorder";
import { injectedRunScope } from "../workspace/injected-task-runs";
import { judgmentKind } from "./plan-rules";
import type { RunFacts } from "./plan-rules";

/** Longest log excerpt handed to a supervisor turn. */
export const LOG_EXCERPT_LINES = 40;
const LOG_EXCERPT_BYTES = 6_000;

/** A task's run facts plus the PR it opened, when it did. */
export interface TaskRunFacts extends RunFacts {
  runId?: number;
  prUrl?: string;
}

function toFacts(run: RunRecord): TaskRunFacts {
  return {
    runId: run.id,
    status: run.status,
    ...(run.prUrl ? { prUrl: run.prUrl } : {}),
    ...(run.outcomeClass ? { outcomeClass: run.outcomeClass } : {}),
    ...(run.outcomeReason ? { outcomeReason: run.outcomeReason } : {}),
    ...(run.failureStage ? { failureStage: run.failureStage } : {}),
    ...(run.failureCause ? { failureCause: run.failureCause } : {}),
  };
}

/**
 * Whether `text` names the pull request at `prUrl` (`…/pull/12` does not
 * match inside `…/pull/123`).
 */
export function namesPullRequest(text: string, prUrl: string): boolean {
  const url = prUrl.replace(/\/+$/, "");
  for (let at = text.indexOf(url); at !== -1; at = text.indexOf(url, at + 1)) {
    if (!/\d/.test(text[at + url.length] ?? "")) return true;
  }
  return false;
}

/**
 * The latest claim's run of an ad-hoc task: the newest scoped run that
 * started after the row was claimed (an older run belongs to an earlier
 * attempt).
 */
export function readTaskRunFacts(dbPath: string, task: InjectedTask): TaskRunFacts | undefined {
  let store: RunStore | undefined;
  try {
    store = new RunStore(dbPath, { readonly: true });
    const scope = injectedRunScope(task);
    const latest = store
      .listRuns({ taskKey: task.taskKey, limit: 20, offset: 0 })
      .find((run) => run.origin === scope.origin && run.repo === scope.repo);
    if (!latest) return undefined;
    if (task.startedAt !== undefined && latest.startedAt < task.startedAt) return undefined;
    return toFacts(latest);
  } catch {
    return undefined;
  } finally {
    store?.close();
  }
}

/**
 * The recorded caveat of a finished task that reported `partial` and whose pull
 * request is open or merged; undefined for any other task.
 */
export function deliveredPartial(
  queue: Pick<InjectedTaskStore, "dependencyFacts">,
  dbPath: string,
  task: InjectedTask,
): string | undefined {
  if (task.status !== "done") return undefined;
  const run = readTaskRunFacts(dbPath, task);
  if (!run?.prUrl || judgmentKind(run, false) !== "partial") return undefined;
  const [facts] = queue.dependencyFacts([task.taskKey]);
  return facts && classifyDependency(facts).state !== "blocked" ? run.outcomeReason : undefined;
}

/** The last lines of the task's newest harness log (redacted), or undefined. */
export function readLogExcerpt(workspaceDir: string, taskKey: string): string | undefined {
  try {
    const dir = harnessLogsDir(workspaceDir);
    const newest = listHarnessLogs({ taskKey, limit: 1 }, dir)[0];
    if (!newest) return undefined;
    const content = readHarnessLogContent(newest.name, { maxBytes: LOG_EXCERPT_BYTES, dir });
    if (!content) return undefined;
    const lines = content.content.trimEnd().split("\n");
    return lines.slice(-LOG_EXCERPT_LINES).join("\n");
  } catch {
    return undefined;
  }
}
