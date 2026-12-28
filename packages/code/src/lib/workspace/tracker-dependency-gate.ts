/**
 * Dependency gate for polled tracker tickets with blockers: native ones (Jira
 * "is blocked by" links, Linear `blocks` relations, GitHub issue
 * dependencies, GitLab blocking links, Azure DevOps predecessors, Asana
 * dependencies) or a `Depends on:` description line (Trello, markdown).
 *
 * The fleet executor calls the gate after routing and before it touches git
 * or starts the task subprocess, so a held-back ticket is never transitioned
 * or commented on. The verdict is persisted in `tracker_dependencies` (shown
 * by `worker queue` and the dashboard) and the poller re-evaluates the ticket
 * on its next tick.
 *
 * Blockers resolve through {@link trackerBlockerFacts}: blockers this worker
 * implemented follow the same merged/stacked rules as ad-hoc dependencies;
 * others count once the tracker reports them done.
 */

import { evaluateDependencyGate, resolveDependencyMode } from "../dependencies/gate";
import type {
  DependencyFacts,
  DependencyGateDecision,
  DependencyMode,
  MergeStateAnswer,
  StackBase,
} from "../dependencies/gate";
import { trackerBlockerFacts } from "../dependencies/tracker-facts";
import { isUnresolvedBlocker, readBlockerLocalFacts } from "../dependencies/tracker-local-facts";
import { TrackerDependencyStore } from "../state/tracker-dependencies";
import { supportsDependencies } from "../trackers/capabilities";
import type { TaskBlocker, TaskTrackerClient } from "../trackers/client";
import type { WorkerState } from "../state/worker-state";
import { findTeam } from "./config";
import { repoGitHubSlug } from "./env";
import type { WorkspaceConfig } from "./config";
import { createDependencyMergeStateResolver } from "./dependency-merge-state";
import type { UnknownMergeStateLookup } from "./injected-acquirer";
import { TrackerMergeStates } from "./tracker-merge-state";

/**
 * The gate's answer for one ticket. A stacked verdict's base is passed to the
 * task subprocess, which records the ticket's `stacked_on` only once its
 * pipeline actually targets that base.
 */
export type TrackerGateOutcome =
  | { kind: "ready"; stackedOn?: StackBase }
  | { kind: "waiting" | "blocked"; reason: string };

/** Gate one routed ticket: `(taskKey, repo)` → outcome. */
export type TrackerDependencyGate = ((
  taskKey: string,
  repo: string,
) => Promise<TrackerGateOutcome>) & {
  /** Clear waits of tickets the poll search no longer returns. */
  clearStaleWaits?: (polledKeys: ReadonlySet<string>) => void;
};

export interface TrackerDependencyGateOptions {
  /** Workspace DB (`state/queue.db`): runs, PR registry, gate state. */
  dbPath: string;
  /** Tracker type of the polled source (`jira`, `linear`, `github`, …). */
  tracker: string;
  /** Team of the polled source (multi-team workspaces). */
  team?: string;
  /** The tracker's native blockers for a ticket. */
  getBlockers: (taskKey: string) => Promise<TaskBlocker[]>;
  /**
   * Mode for this source and the ticket's routed repo, read per evaluation so
   * config reloads apply.
   */
  mode: (repo: string) => DependencyMode;
  /**
   * Ask the code host whether a blocker's PR merged (see
   * `InjectedTaskAcquirerOptions.resolveMergeState`); without it, the gate
   * relies on the PR registry alone.
   */
  resolveMergeState?: (lookup: UnknownMergeStateLookup) => Promise<MergeStateAnswer | null>;
  /** Per-lookup timeout (defaults to `MERGE_STATE_LOOKUP_TIMEOUT_MS`). */
  lookupTimeoutMs?: number;
  /** Log prefix (`[fleet:platform]`). */
  scope?: string;
  now?: () => number;
}

/** How often an unchanged blocker-read failure is logged again. */
const READ_ERROR_REWARN_MS = 10 * 60_000;

/** One ticket being gated, with the blockers its tracker reported. */
interface GatedTicket {
  taskKey: string;
  /** Repo the ticket routed to. */
  repo: string;
  blockers: readonly TaskBlocker[];
  /** Unique blocker keys. */
  keys: string[];
  mode: DependencyMode;
}

/** Evaluates tickets of one polled source and persists each verdict. */
class TrackerTicketGate {
  private readonly now: () => number;
  private readonly scope: string;
  private readonly mergeStates: TrackerMergeStates;
  /** When a blocker-read failure was last logged, per ticket. */
  private readonly lastReadErrorWarning = new Map<string, number>();
  /** One connection per gate, opened on first use (not per evaluation). */
  private store: TrackerDependencyStore | undefined;

  constructor(private readonly options: TrackerDependencyGateOptions) {
    this.now = options.now ?? Date.now;
    this.scope = options.scope ?? "[fleet]";
    this.mergeStates = new TrackerMergeStates({
      resolve: options.resolveMergeState,
      timeoutMs: options.lookupTimeoutMs,
      scope: this.scope,
      now: this.now,
    });
  }

  /** The gate's entry point: never rejects. */
  async run(taskKey: string, repo: string): Promise<TrackerGateOutcome> {
    try {
      return await this.evaluate(taskKey, repo);
    } catch (error) {
      // A state DB error (locked, corrupt, schema drift) must not reject: the
      // poller has already claimed the ticket's change, and a rejected run
      // would leave it claimed until the ticket is edited again. Fail closed
      // with a "waiting" verdict (not persisted: the DB is what failed) so the
      // poller re-admits the ticket next tick; reopen the connection then.
      const reason = `could not evaluate ${taskKey}'s blockers: ${(error as Error).message}`;
      console.warn(`⚠️  ${this.scope} ${taskKey} waiting: ${reason}`);
      this.dropStore();
      return { kind: "waiting", reason };
    }
  }

  clearStaleWaits(polledKeys: ReadonlySet<string>): void {
    this.openStore().clearWaitsExcept(this.options.team, polledKeys);
  }

  private openStore(): TrackerDependencyStore {
    return (this.store ??= new TrackerDependencyStore(this.options.dbPath));
  }

  private dropStore(): void {
    try {
      this.store?.close();
    } catch {
      // Already unusable; dropping the handle is enough.
    }
    this.store = undefined;
  }

  private async evaluate(taskKey: string, repo: string): Promise<TrackerGateOutcome> {
    let blockers: TaskBlocker[] = [];
    let readError: string | undefined;
    try {
      const reported = await this.options.getBlockers(taskKey);
      blockers = reported.filter((blocker) => blocker.key !== taskKey);
    } catch (error) {
      // Fail closed: starting out of order is worse than one more poll.
      readError = `could not read ${taskKey}'s blockers from ${this.options.tracker}: ${(error as Error).message}`;
    }

    const store = this.openStore();
    const keys = [...new Set(blockers.map((blocker) => blocker.key))];
    const ticket = { taskKey, repo, blockers, keys, mode: this.options.mode(repo) };
    if (readError) return this.holdUnreadable(store, ticket, readError);
    if (keys.length === 0) {
      // `stacked_on` is kept: an earlier stacked run's PR may still target
      // that base (see TrackerDependencyStore.clear).
      store.clear(taskKey, this.options.team);
      return { kind: "ready" };
    }

    const outcome = await this.decide(store, ticket);
    if (this.record(store, ticket, outcome)) this.logVerdict(ticket, outcome);
    return outcome;
  }

  /** Hold back a ticket whose blockers the tracker did not return. */
  private holdUnreadable(
    store: TrackerDependencyStore,
    ticket: GatedTicket,
    reason: string,
  ): TrackerGateOutcome {
    const { taskKey } = ticket;
    const outcome: TrackerGateOutcome = { kind: "waiting", reason };
    const changed = this.record(store, ticket, outcome);
    // Repeat the warning at a bounded interval so a ticket the gate cannot
    // read never stalls silently (the verdict row is also listed by
    // `worker queue`).
    const lastWarned = this.lastReadErrorWarning.get(taskKey);
    if (changed || lastWarned === undefined || this.now() - lastWarned >= READ_ERROR_REWARN_MS) {
      this.lastReadErrorWarning.set(taskKey, this.now());
      console.warn(`⚠️  ${this.scope} ${taskKey} waiting: ${reason}`);
    }
    return outcome;
  }

  private async decide(
    store: TrackerDependencyStore,
    ticket: GatedTicket,
  ): Promise<TrackerGateOutcome> {
    const { decision, facts } = await this.decideInMode(
      store,
      ticket,
      ticket.mode,
      this.readFacts(store, ticket),
    );
    if (decision.kind !== "ready") return { kind: decision.kind, reason: decision.reason };
    const base = decision.stackedOn;
    if (!base) return { kind: "ready" };
    // A branch can only be stacked on within one repository.
    const baseRepo = facts.find((entry) => entry.key === base.taskKey)?.latestRun?.repo;
    if (baseRepo === undefined || baseRepo === ticket.repo) {
      return { kind: "ready", stackedOn: base };
    }
    // Unstackable, so every blocker must merge: evaluate in merged mode,
    // which also asks the code host about the base's possibly stale
    // `open` PR row (same cooldown as any other lookup).
    const { decision: merged } = await this.decideInMode(store, ticket, "merged", facts);
    if (merged.kind === "ready") return { kind: "ready" };
    if (merged.kind === "blocked") return { kind: "blocked", reason: merged.reason };
    return {
      kind: "waiting",
      reason:
        `${base.taskKey} PR #${base.prNumber} not merged (it is in repo ${baseRepo}, ` +
        `not ${ticket.repo}, so it cannot be stacked on)`,
    };
  }

  /**
   * Evaluate the gate in one mode. When the code host settles a PR an unmet
   * decision waits on, the facts are read again and the gate re-evaluated.
   */
  private async decideInMode(
    store: TrackerDependencyStore,
    ticket: GatedTicket,
    mode: DependencyMode,
    facts: DependencyFacts[],
  ): Promise<{ decision: DependencyGateDecision; facts: DependencyFacts[] }> {
    const decision = evaluateDependencyGate(mode, facts);
    if (decision.kind === "ready" || decision.mergeStateLookups.length === 0) {
      return { decision, facts };
    }
    if (!(await this.mergeStates.lookUp(decision, facts, ticket.repo))) return { decision, facts };
    const updated = this.readFacts(store, ticket);
    return { decision: evaluateDependencyGate(mode, updated), facts: updated };
  }

  /** The blockers' facts, with the code host's answers applied. */
  private readFacts(store: TrackerDependencyStore, ticket: GatedTicket): DependencyFacts[] {
    const local = readBlockerLocalFacts(store.connection(), this.options, ticket.blockers);
    return trackerBlockerFacts(ticket.blockers, local).map((entry) =>
      this.mergeStates.overlay(entry, ticket.repo),
    );
  }

  /** Persist the verdict; true when it changed. */
  private record(
    store: TrackerDependencyStore,
    ticket: GatedTicket,
    outcome: TrackerGateOutcome,
  ): boolean {
    return store.record(
      {
        taskKey: ticket.taskKey,
        team: this.options.team,
        tracker: this.options.tracker,
        repo: ticket.repo,
        dependsOn: ticket.keys,
        dependencyMode: ticket.mode,
        state: outcome.kind === "ready" ? null : outcome.kind,
        reason: outcome.kind === "ready" ? null : outcome.reason,
      },
      this.now(),
    );
  }

  /** Log a changed verdict. */
  private logVerdict(ticket: GatedTicket, outcome: TrackerGateOutcome): void {
    const { scope } = this;
    const { taskKey, blockers, keys } = ticket;
    if (outcome.kind === "ready") {
      // `stacked_on` is recorded by the task subprocess once its pipeline
      // confirms the stack (see recordTrackerStackedOn): an explicit
      // `Target branch:` or a base missing on the remote drops it.
      console.log(`✅ ${scope} ${taskKey} blockers satisfied (${keys.join(", ")})`);
      return;
    }
    if (outcome.kind === "blocked") {
      console.warn(`⛔ ${scope} ${taskKey} blocked: ${outcome.reason}`);
    } else {
      console.log(`⏳ ${scope} ${taskKey} waiting: ${outcome.reason}`);
    }
    // A blocker the tracker cannot find (a typo, a deleted card) waits until
    // the description is edited; surface it so the stall is noticed.
    const missing = blockers.filter(isUnresolvedBlocker).map((blocker) => blocker.key);
    if (missing.length > 0) {
      console.warn(
        `⚠️  ${scope} ${taskKey} names blockers ${this.options.tracker} cannot find: ` +
          `${missing.join(", ")} (fix the ticket's dependencies if they are not ad-hoc tasks)`,
      );
    }
  }
}

/** Build the gate for one polled tracker source. */
export function createTrackerDependencyGate(
  options: TrackerDependencyGateOptions,
): TrackerDependencyGate {
  const ticketGate = new TrackerTicketGate(options);
  const gate: TrackerDependencyGate = (taskKey, repo) => ticketGate.run(taskKey, repo);
  gate.clearStaleWaits = (polledKeys) => ticketGate.clearStaleWaits(polledKeys);
  return gate;
}

/**
 * Native-blocker gate wiring for one polled tracker source: the gate plus the
 * poll hook that clears waits of tickets the query no longer returns. Empty
 * when the tracker does not model blockers. The mode follows
 * `[[teams]].dependency_mode`, else `[defaults].dependency_mode`, else the
 * repo's default (`resolveDependencyMode`), read per evaluation so config
 * reloads apply.
 */
export function trackerDependencyDeps(input: {
  config: WorkspaceConfig;
  workspaceDir: string;
  state: { dbPath: string; workerState: Pick<WorkerState, "markAgentPrClosed"> };
  tracker: string;
  teamName?: string;
  getTracker: () => TaskTrackerClient;
}): {
  dependencyGate?: TrackerDependencyGate;
  onPolledTasks?: (keys: ReadonlySet<string>) => void;
} {
  if (!supportsDependencies(input.tracker)) return {};
  const { config, teamName, state } = input;
  const dependencyGate = createTrackerDependencyGate({
    dbPath: state.dbPath,
    tracker: input.tracker,
    team: teamName,
    getBlockers: async (taskKey) => {
      const client = input.getTracker();
      return client.getBlockers ? client.getBlockers(taskKey) : [];
    },
    mode: (repoName) => {
      const repo = config.repos.find((candidate) => candidate.name === repoName);
      return resolveDependencyMode({
        configured:
          (teamName ? findTeam(config, teamName)?.dependencyMode : undefined) ??
          config.defaults.dependencyMode,
        stackMaintained: repo !== undefined && repoGitHubSlug(repo) !== undefined,
      });
    },
    resolveMergeState: createDependencyMergeStateResolver({
      config,
      workspaceDir: input.workspaceDir,
      workerState: state.workerState,
    }),
    scope: teamName ? `[fleet:${teamName}]` : "[fleet]",
  });
  return {
    dependencyGate,
    onPolledTasks: (keys) => dependencyGate.clearStaleWaits?.(keys),
  };
}
