/**
 * Wire Linear delegation into the workspace worker: the relay handlers and the
 * timer that retries delegations the poller cannot see.
 */

import type { TaskPollOutcome } from "../acquirers/task-polling";
import type { AgentSelection } from "../agent/selection";
import type { DashboardFeedbackTrigger } from "../review/mention-trigger";
import { AgentSessionStore } from "../state/agent-sessions";
import { isTicketLocked } from "../task/ticket-lock";
import { RunStore } from "../state/run-recorder";
import type { AgentPr } from "../state/worker-state";
import { createDelegationHandlers } from "../relay/delegation-handlers";
import type { DelegationHandlerOptions, DelegationSource } from "../relay/delegation-types";
import { createAgentSessionApi } from "../trackers/linear/agent-session";
import type { TaskSupervisor } from "../worker/supervisor";
import type { Acquirer } from "../../worker";
import type { WorkspaceConfig } from "./config";
import { teamTrackerEnv } from "./env";
import {
  createGatedFleetTaskExecutor,
  isRoutedAgentBlocked,
  resolveActionedSource,
} from "./fleet-executor";
import type { FleetExecutorDeps, RepoManagerLike } from "./fleet-executor";
import type { RelayTaskSourceRuntime } from "./fleet-event-acquirers";
import type { openWorkspaceState } from "./state";
import { findTaskClaim } from "./task-claims";
import type { WorkerReloadRegistry } from "./worker-runtime";

export interface FleetDelegationOptions {
  config: WorkspaceConfig;
  workspaceDir: string;
  state: ReturnType<typeof openWorkspaceState>;
  repoManager: RepoManagerLike;
  sources: RelayTaskSourceRuntime[];
  supervisor?: TaskSupervisor;
  addressPr?: DelegationHandlerOptions["addressPr"];
  /** The GitLab MR follow-up job; absent without GitLab credentials. */
  addressMr?: (mr: AgentPr, trigger: DashboardFeedbackTrigger) => Promise<TaskPollOutcome>;
  runtime?: WorkerReloadRegistry;
  intervalSeconds: number;
  workerLabel?: string;
  verbose?: boolean;
  /** Pins delegated runs to one agent. No workspace setting provides it yet. */
  agentSelection?: AgentSelection;
  /** Injected for tests; the fleet executor's defaults otherwise. */
  runTask?: FleetExecutorDeps["runTask"];
}

/** `null` without a Linear tracker source (sources are fixed at startup). */
export function buildFleetDelegation(options: FleetDelegationOptions) {
  if (!options.sources.some((source) => source.tracker === "linear")) return null;
  const { config, workspaceDir, state } = options;
  const store = new AgentSessionStore(state.dbPath);
  const runs = new RunStore(state.dbPath);
  const openMr = (url: string) =>
    state.workerState
      .listOpenAgentChangeRequests()
      .find((mr) => mr.provider === "gitlab" && mr.webUrl === url);
  const { addressMr } = options;

  const toSource = (source: FleetDelegationOptions["sources"][number]): DelegationSource => {
    const { team, getTracker } = source;
    const deps: FleetExecutorDeps = {
      config,
      workspaceDir,
      skips: state.skips,
      repoManager: options.repoManager,
      team,
      actionedSource: resolveActionedSource(config, team),
      supervisor: options.supervisor,
      runTask: options.runTask,
    };
    // Where each attempted task routes, for the retry check below.
    const routables = new Map<string, Parameters<typeof isRoutedAgentBlocked>[1]>();
    return {
      team: team?.name ?? "",
      api: () =>
        createAgentSessionApi(
          team
            ? teamTrackerEnv(team, workspaceDir)
            : { ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir },
        ),
      getTask: async (taskKey) => getTracker!().getTask(taskKey),
      execute: (taskKey, routable, hooks) => {
        routables.set(taskKey, routable);
        return createGatedFleetTaskExecutor(deps, {
          source: team ? `delegation:linear:${team.name}` : "delegation:linear",
          dependencyGate: source.dependencyGate,
          callerReportsDeferral: true,
          agentSelection: options.agentSelection,
          ...hooks,
        })(taskKey, routable);
      },
      isTaskActionedUnchanged: source.isTaskActionedUnchanged,
      heldTaskKeys: source.heldTaskKeys,
      activeRun: (taskKey) => findTaskClaim(workspaceDir, team?.name, taskKey),
      ticketLocked: (taskKey) => isTicketLocked(taskKey, workspaceDir),
      agentsExhausted: (taskKey) => {
        const pinned = options.agentSelection?.harness;
        const routable = routables.get(taskKey);
        // Repo unknown (after a restart): attempt it, and the executor judges.
        if (!pinned && !routable) return false;
        return isRoutedAgentBlocked(deps, routable, pinned);
      },
    };
  };

  const handlers = createDelegationHandlers({
    store,
    sources: (team) =>
      options.sources
        .filter(
          (source) =>
            source.tracker === "linear" &&
            source.getTracker &&
            (team === undefined || source.team?.name === team),
        )
        .map(toSource),
    taskRuns: (taskKey, team) =>
      runs.listRuns({ taskKey }).filter((run) => (run.team ?? "") === team),
    recordStoppedRunChange: (run, branch, change) => {
      runs.setRunPr(run.id, {
        repo: change.projectPath,
        prNumber: change.number,
        url: change.webUrl,
      });
      state.workerState.recordAgentChangeRequest(change, {
        branch,
        taskKey: run.taskKey,
        ticketUrl: run.ticketUrl,
      });
    },
    isAgentPrOpen: (slug, prNumber) =>
      state.workerState.listOpenAgentPrs(slug).some((pr) => pr.prNumber === prNumber),
    addressPr: options.addressPr,
    isAgentMrOpen: (url) => openMr(url) !== undefined,
    addressMr:
      addressMr &&
      (async (url, trigger) => {
        // Closed since it was picked: the reply stays queued and the retry says so.
        const mr = openMr(url);
        return mr ? addressMr(mr, trigger) : "deferred";
      }),
    workerLabel: options.workerLabel ?? "this worker",
    verbose: options.verbose,
  });

  const drain = () =>
    void handlers.drain().catch((error: unknown) => {
      console.warn(`⚠️  [linear-delegation] retry failed: ${(error as Error).message}`);
    });
  let timer: ReturnType<typeof setInterval> | undefined;
  const arm = (seconds: number) => {
    clearInterval(timer);
    timer = setInterval(drain, seconds * 1000);
  };
  const acquirer: Acquirer = {
    name: "linear-delegation",
    start: () => {
      arm(options.intervalSeconds);
      drain();
    },
    stop: () => clearInterval(timer),
  };
  options.runtime?.onPollIntervalChange((seconds) => {
    if (timer) arm(seconds);
  });

  const { drain: _drain, ...relayHandlers } = handlers;
  return { handlers: relayHandlers, acquirer };
}
