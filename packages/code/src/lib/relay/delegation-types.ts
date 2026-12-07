/**
 * What the Linear agent session handlers need from the workspace worker (see
 * `delegation-handlers.ts` and `session-reply-handlers.ts`).
 */

import type { TaskPollOutcome } from "../acquirers/task-polling";
import type { DashboardFeedbackTrigger } from "../review/mention-trigger";
import type { AgentSessionStore } from "../state/agent-sessions";
import type { RunRecord } from "../state/run-recorder";
import type { AgentSessionApi } from "../trackers/linear/agent-session";
import type { RoutableTask } from "../workspace/router";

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
    onUnrouted: (reason: "ambiguous" | "unrouted") => void,
  ): Promise<TaskPollOutcome>;
  isTaskActionedUnchanged?: (taskKey: string, updated?: string) => Promise<boolean>;
  heldTaskKeys?: () => ReadonlySet<string>;
}

export interface DelegationHandlerOptions {
  store: AgentSessionStore;
  /** The Linear source of a team (`undefined`: the only one), or `null`. */
  source(team: string | undefined): DelegationSource | null;
  /** The newest run of a task. */
  latestRun(taskKey: string): RunRecord | undefined;
  isAgentPrOpen(slug: string, prNumber: number): boolean;
  /** Absent without GitHub credentials. */
  addressPr?: (
    slug: string,
    prNumber: number,
    trigger: DashboardFeedbackTrigger,
  ) => Promise<TaskPollOutcome>;
  /** The relay worker label shown in the first activity. */
  workerLabel: string;
  verbose?: boolean;
  now?: () => number;
}

/** Source and session access for an envelope or row; `null` means ignore it. */
export function connectSession(
  options: Pick<DelegationHandlerOptions, "source">,
  team: string | undefined,
): { source: DelegationSource; api: AgentSessionApi } | null {
  const source = options.source(team);
  const api = source?.api();
  return source && api ? { source, api } : null;
}
