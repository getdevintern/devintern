/**
 * Who asked for the work behind an agent PR, for the auto-merge merge-safety
 * review. Only a request a human demonstrably wrote counts as
 * operator-requested; everything else, and every lookup problem, is
 * agent-originated, so the review never gets task text it should not trust.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { InjectedTaskStore } from "../state/injected-tasks";
import { findInjectedTaskOutputParent } from "../state/run-outputs";
import { RunStore } from "../state/run-store";
import { resolveQueueDbPath } from "../state/webhook-queue";
import { WorkerState } from "../state/worker-state";

/** Ad-hoc task key prefix (`devintern worker add`). */
const AD_HOC_KEY_PREFIX = "local-";

/** Idempotency-key prefix of orchestrator plan tasks (`planTaskIdempotencyKey`). */
const PLAN_KEY_PREFIX = "plan:";

/**
 * Actors a person drives: `devintern worker add` and the dashboard's new-task
 * form. Anything else (supervisors, orphan recovery, automations, unknown
 * origins) is not trusted as a human request.
 */
const HUMAN_ACTORS: ReadonlySet<string> = new Set(["local:add", "local:dashboard"]);

/** Longest task title or description passed to the review. */
export const MAX_TASK_TITLE_CHARS = 300;
export const MAX_TASK_DESCRIPTION_CHARS = 4000;

/** The facts of an ad-hoc task row the classification reads. */
export interface AdHocTaskFacts {
  title: string;
  body: string;
  actor: string;
  parentRunId?: number;
  idempotencyKey?: string;
}

/** The facts of a task's latest run the classification reads. */
export interface TaskRunFacts {
  origin: string;
  automationId?: string;
  /** Ticket description snapshot captured when the run started. */
  taskDescription?: string;
}

/** Read access to the records that show where a task came from. */
export interface ProvenanceLookups {
  /** The task key of the agent PR; `undefined` when unrecorded. May throw. */
  prTaskKey(): string | undefined;
  /** The queued ad-hoc task with this key; `null` when absent or pruned. May throw. */
  adHocTask(taskKey: string): AdHocTaskFacts | null;
  /** The run that recorded delegating this task, even after its row was pruned. May throw. */
  delegatingRun(taskKey: string): number | undefined;
  /** The latest run for this task key. May throw. */
  latestRun(taskKey: string): TaskRunFacts | null;
}

/** Provenance of the task behind a PR. */
export type TaskProvenance =
  | {
      kind: "operator";
      taskKey: string;
      source: "tracker-ticket" | "ad-hoc";
      title?: string;
      description?: string;
    }
  | { kind: "agent"; reason: string };

const agent = (reason: string): TaskProvenance => ({ kind: "agent", reason });

function classifyAdHoc(taskKey: string, lookups: ProvenanceLookups): TaskProvenance {
  const task = lookups.adHocTask(taskKey);
  if (!task) return agent("the ad-hoc task record is gone");
  if (task.parentRunId !== undefined) return agent("an agent run delegated the task");
  if (lookups.delegatingRun(taskKey) !== undefined) return agent("an agent run delegated the task");
  if (!HUMAN_ACTORS.has(task.actor)) return agent(`the task was enqueued by ${task.actor}`);
  if (task.idempotencyKey?.startsWith(PLAN_KEY_PREFIX)) return agent("an orchestrator plan task");
  const run = lookups.latestRun(taskKey);
  if (run?.automationId) return agent("an automation ran the task");
  return {
    kind: "operator",
    taskKey,
    source: "ad-hoc",
    title: task.title,
    description: task.body,
  };
}

function classifyTicket(taskKey: string, lookups: ProvenanceLookups): TaskProvenance {
  const run = lookups.latestRun(taskKey);
  if (!run) return agent("no run record for the ticket");
  // Tracker pickups record origin `task`; error monitors, automations, and
  // CI-fix or conflict runs record their own origins.
  if (run.origin !== "task" || run.automationId) return agent(`the run origin is ${run.origin}`);
  return {
    kind: "operator",
    taskKey,
    source: "tracker-ticket",
    ...(run.taskDescription ? { description: run.taskDescription } : {}),
  };
}

/** Classify the task behind a PR. Fails closed: any problem is agent-originated. */
export function classifyTaskProvenance(lookups: ProvenanceLookups): TaskProvenance {
  try {
    const taskKey = lookups.prTaskKey();
    if (!taskKey) return agent("the PR has no recorded task");
    return taskKey.startsWith(AD_HOC_KEY_PREFIX)
      ? classifyAdHoc(taskKey, lookups)
      : classifyTicket(taskKey, lookups);
  } catch (error) {
    return agent(`lookup failed: ${(error as Error).message}`);
  }
}

/** {@link ProvenanceLookups} over the workspace queue database. */
export function workspaceProvenanceLookups(
  repo: string,
  prNumber: number,
  dbPath: string = resolveQueueDbPath(),
): ProvenanceLookups {
  const open = <T extends { close(): void }>(make: () => T): T => {
    if (!existsSync(dbPath)) throw new Error("the workspace database does not exist");
    return make();
  };
  const withStore = <T extends { close(): void }, R>(make: () => T, read: (store: T) => R): R => {
    const store = open(make);
    try {
      return read(store);
    } finally {
      store.close();
    }
  };
  return {
    prTaskKey: () =>
      withStore(
        () => new WorkerState(dbPath, { readonly: true }),
        (state) =>
          state
            .listOpenAgentPrs(repo)
            .find((pr) => pr.prNumber === prNumber && pr.repo.toLowerCase() === repo.toLowerCase())
            ?.taskKey,
      ),
    adHocTask: (taskKey) =>
      withStore(
        () => new InjectedTaskStore(dbPath, { readonly: true }),
        (store) => store.getByTaskKey(taskKey),
      ),
    delegatingRun: (taskKey) =>
      withStore(
        () => {
          const db = new Database(dbPath, { readonly: true });
          return { db, close: () => db.close() };
        },
        ({ db }) => findInjectedTaskOutputParent(db, taskKey),
      ),
    latestRun: (taskKey) =>
      withStore(
        () => new RunStore(dbPath, { readonly: true }),
        (store) => store.latestRunBy("task_key", [taskKey]).get(taskKey) ?? null,
      ),
  };
}

/** Cap text at `max` characters, marking the cut. */
export function capTaskText(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}\n[truncated]` : trimmed;
}

/** The operator-requested task behind a PR, or `undefined` for anything else. */
export function operatorTaskFor(
  repo: string,
  prNumber: number,
  lookups: ProvenanceLookups = workspaceProvenanceLookups(repo, prNumber),
): Extract<TaskProvenance, { kind: "operator" }> | undefined {
  const provenance = classifyTaskProvenance(lookups);
  return provenance.kind === "operator" ? provenance : undefined;
}
