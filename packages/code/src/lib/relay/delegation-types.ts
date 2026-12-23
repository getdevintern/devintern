/**
 * What the Linear agent session handlers need from the workspace worker (see
 * `delegation-handlers.ts` and `session-reply-handlers.ts`).
 */

import type { TaskPollOutcome } from "../acquirers/task-polling";
import type { ChangeRequestIdentity } from "../code-host/provider";
import type { DashboardFeedbackTrigger } from "../review/mention-trigger";
import type { AgentSessionStore } from "../state/agent-sessions";
import type { RunRecord } from "../state/run-recorder";
import type { AgentSessionApi } from "../trackers/linear/agent-session";
import type { RoutableTask } from "../workspace/router";
import type { TaskClaim } from "../workspace/task-claims";

/** The tracker source one delegation runs through. */
export interface DelegationSource {
  /** Team name; empty for a workspace without teams. */
  team: string;
  /** Session access, or `null` without an OAuth connection. */
  api(): AgentSessionApi | null;
  getTask(
    taskKey: string,
  ): Promise<{ key: string; updated?: string; labels?: string[]; components?: string[] }>;
  /** The fleet executor: routing, dependency gate, and concurrency limits apply. */
  execute(
    taskKey: string,
    routable: RoutableTask,
    hooks: {
      onUnrouted: (reason: "ambiguous" | "unrouted") => void;
      isCancelled: () => boolean;
      onDeferred: (reason: "claimed" | "no_agent" | "repo_held", repo?: string) => void;
    },
  ): Promise<TaskPollOutcome>;
  /** The queued or running run of a task, whichever path started it. */
  activeRun?: (taskKey: string) => TaskClaim | undefined;
  isTaskActionedUnchanged?: (taskKey: string, updated?: string) => Promise<boolean>;
  heldTaskKeys?: () => ReadonlySet<string>;
  /** Whether another process (e.g. a manual run) holds the ticket. */
  ticketLocked?: (taskKey: string) => boolean;
  /**
   * Whether no coding agent this delegation may use can start: its pinned one
   * is usage-limited, or unpinned, the whole chain is limited or cooling down.
   */
  agentsExhausted?: (taskKey: string) => boolean;
}

export interface DelegationHandlerOptions {
  store: AgentSessionStore;
  /** The Linear sources of a team (`undefined`: all of them). */
  sources(team: string | undefined): DelegationSource[];
  /** A team's runs of a task, newest first. */
  taskRuns(taskKey: string, team: string): RunRecord[];
  /** Record a pull request a stopped run opened but did not get to record itself. */
  recordStoppedRunChange?: (run: RunRecord, branch: string, change: ChangeRequestIdentity) => void;
  isAgentPrOpen(slug: string, prNumber: number): boolean;
  /** Absent without GitHub credentials. */
  addressPr?: (
    slug: string,
    prNumber: number,
    trigger: DashboardFeedbackTrigger,
  ) => Promise<TaskPollOutcome>;
  /** Whether a URL is one of DevIntern's open GitLab merge requests. */
  isAgentMrOpen(url: string): boolean;
  /** Absent without GitLab credentials. */
  addressMr?: (url: string, trigger: DashboardFeedbackTrigger) => Promise<TaskPollOutcome>;
  /** The relay worker label shown in the first activity. */
  workerLabel: string;
  verbose?: boolean;
  now?: () => number;
}

/** Source and session access for an envelope or row; `null` means ignore it. */
export function connectSession(
  options: Pick<DelegationHandlerOptions, "sources">,
  team: string | undefined,
): { source: DelegationSource; api: AgentSessionApi } | null {
  const [source, ...others] = options.sources(team);
  const api = others.length === 0 ? source?.api() : null;
  return source && api ? { source, api } : null;
}

/** The newest run of a task that could have produced code (not an estimation). */
export function latestWorkRun(
  options: Pick<DelegationHandlerOptions, "taskRuns">,
  taskKey: string,
  team: string,
): RunRecord | undefined {
  return options.taskRuns(taskKey, team).find((run) => run.origin !== "estimate");
}
