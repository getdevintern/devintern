/**
 * The agent session recorded on a run's `implementation` stage, so a retry of
 * a run a usage limit interrupted can continue the same conversation.
 */

import { realpathSync } from "fs";
import { RunStore } from "./run-store";
import type { RunStageRecord } from "./run-types";

export interface RecordedAgentSession {
  /** Session id as the agent CLI knows it. */
  id: string;
  /** Harness machine name (`claude-code`), not its display name. */
  harness: string;
  /** Real path of the directory the agent ran in; CLIs scope sessions to it. */
  cwd: string;
}

/** `path` with symlinks resolved, or as given when it does not exist. */
export function sessionDirectory(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** `detail.session` of a stage row, when it is present and well formed. */
export function parseRecordedAgentSession(
  detail: string | undefined,
): RecordedAgentSession | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail ?? "");
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("session" in parsed)) return undefined;
  const session = parsed.session;
  if (typeof session !== "object" || session === null) return undefined;
  if (!("id" in session) || !("harness" in session) || !("cwd" in session)) return undefined;
  const { id, harness, cwd } = session;
  if (!nonEmptyString(id) || !nonEmptyString(harness) || !nonEmptyString(cwd)) return undefined;
  return { id, harness, cwd };
}

/** The session of a run's interrupted implementation, from its stage rows. */
export function interruptedAgentSession(
  stages: readonly RunStageRecord[],
): RecordedAgentSession | undefined {
  const implementation = stages.filter((stage) => stage.stage === "implementation").at(-1);
  return implementation?.status === "deferred"
    ? parseRecordedAgentSession(implementation.detail)
    : undefined;
}

/** An interrupted session a retry could continue, and the branch its run was on. */
export interface DeferredSession extends RecordedAgentSession {
  /** Branch of the interrupted run, when it recorded one. */
  branch?: string;
}

/**
 * The agent session a retry of `taskKey` could continue: `harness`'s newest
 * interrupted implementation in the task's trailing deferred runs, else the
 * newest one by any harness. Best-effort; undefined when there is none or the
 * database cannot be read.
 *
 * @param dbPath - Queue database holding the run records
 * @param taskKey - Task about to be retried
 * @param harness - Harness the retry is expected to run on
 */
export function deferredSession(
  dbPath: string,
  taskKey: string,
  harness: string,
): DeferredSession | undefined {
  let store: RunStore | undefined;
  let newest: DeferredSession | undefined;
  try {
    store = new RunStore(dbPath, { readonly: true });
    for (const run of store.listRuns({ taskKey })) {
      if (run.status !== "deferred") break;
      const stages = store.listStages(run.id);
      if (!stages.some((stage) => stage.stage === "implementation")) continue;
      const recorded = interruptedAgentSession(stages);
      if (!recorded) break;
      const session = { ...recorded, ...(run.branch ? { branch: run.branch } : {}) };
      if (session.harness === harness) return session;
      newest ??= session;
    }
    return newest;
  } catch {
    return undefined;
  } finally {
    store?.close();
  }
}
