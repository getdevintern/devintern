/**
 * Wire Linear delegation into the workspace worker: the relay handlers and the
 * timer that retries delegations the poller cannot see.
 */

import { AgentSessionStore } from "../state/agent-sessions";
import { RunStore } from "../state/run-recorder";
import { createDelegationHandlers } from "../relay/delegation-handlers";
import type { DelegationHandlerOptions, DelegationSource } from "../relay/delegation-types";
import { createAgentSessionApi } from "../trackers/linear/agent-session";
import type { TaskSupervisor } from "../worker/supervisor";
import type { Acquirer } from "../../worker";
import type { WorkspaceConfig } from "./config";
import { teamTrackerEnv } from "./env";
import { createGatedFleetTaskExecutor, resolveActionedSource } from "./fleet-executor";
import type { RepoManagerLike } from "./fleet-executor";
import type { RelayTaskSourceRuntime } from "./fleet-event-acquirers";
import type { openWorkspaceState } from "./state";
import type { WorkerReloadRegistry } from "./worker-runtime";

export interface FleetDelegationOptions {
  config: WorkspaceConfig;
  workspaceDir: string;
  state: ReturnType<typeof openWorkspaceState>;
  repoManager: RepoManagerLike;
  sources: RelayTaskSourceRuntime[];
  supervisor?: TaskSupervisor;
  addressPr?: DelegationHandlerOptions["addressPr"];
  runtime?: WorkerReloadRegistry;
  intervalSeconds: number;
  workerLabel?: string;
  verbose?: boolean;
}

/** `null` without a Linear tracker source (sources are fixed at startup). */
export function buildFleetDelegation(options: FleetDelegationOptions) {
  if (!options.sources.some((source) => source.tracker === "linear")) return null;
  const { config, workspaceDir, state } = options;
  const store = new AgentSessionStore(state.dbPath);
  const runs = new RunStore(state.dbPath);

  const toSource = (source: FleetDelegationOptions["sources"][number]): DelegationSource => {
    const { team, getTracker } = source;
    return {
      team: team?.name ?? "",
      api: () =>
        createAgentSessionApi(
          team
            ? teamTrackerEnv(team, workspaceDir)
            : { ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir },
        ),
      getTask: async (taskKey) => getTracker!().getTask(taskKey),
      execute: (taskKey, routable, onUnrouted) =>
        createGatedFleetTaskExecutor(
          {
            config,
            workspaceDir,
            skips: state.skips,
            repoManager: options.repoManager,
            team,
            actionedSource: resolveActionedSource(config, team),
            supervisor: options.supervisor,
          },
          {
            source: team ? `delegation:linear:${team.name}` : "delegation:linear",
            dependencyGate: source.dependencyGate,
            onUnrouted,
          },
        )(taskKey, routable),
      isTaskActionedUnchanged: source.isTaskActionedUnchanged,
      heldTaskKeys: source.heldTaskKeys,
    };
  };

  const handlers = createDelegationHandlers({
    store,
    source: (team) => {
      const matches = options.sources.filter(
        (source) =>
          source.tracker === "linear" &&
          source.getTracker &&
          (team === undefined || source.team?.name === team),
      );
      return matches.length === 1 ? toSource(matches[0]!) : null;
    },
    latestRun: (taskKey) => runs.latestRunBy("task_key", [taskKey]).get(taskKey),
    isAgentPrOpen: (slug, prNumber) =>
      state.workerState.listOpenAgentPrs(slug).some((pr) => pr.prNumber === prNumber),
    addressPr: options.addressPr,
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
