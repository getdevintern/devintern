/**
 * Report a task run into the Linear agent session that delegated its issue:
 * `action` when the agent starts, then `response` or `error` when the run
 * ends. Every function is best-effort and never fails the run.
 */

import { existsSync } from "fs";

import { redactText } from "@devintern/utils";

import { isShuttingDown } from "../cli/shutdown-state";
import {
  AgentSessionStore,
  DEFERRAL_HELD,
  DEFERRAL_POSTED,
  heldDeferral,
  WORKER_REPORTS_DEFERRAL_ENV,
} from "../state/agent-sessions";
import type { AgentSession, AgentSessionContext } from "../state/agent-sessions";
import { getActiveRunContext, RunStore } from "../state/run-recorder";
import type { ActiveRunContext, RunStatus } from "../state/run-recorder";
import { createAgentSessionApi } from "../trackers/linear/agent-session";
import type { AgentSessionApi } from "../trackers/linear/agent-session";

const MAX_REASON_CHARS = 300;

/**
 * Absolute, home-relative, and `file:` paths. A slash that follows a word
 * character (URLs, `origin/main`, `src/a.ts`) is left alone.
 */
const LOCAL_PATH = /(?:file:\/\/|(?<![\w./\\-])(?:~|[A-Za-z]:)?[/\\](?![/\\]))[^\s'"`()<>,;:]+/g;

export interface AgentSessionReportDeps {
  env?: Record<string, string | undefined>;
  dbPath?: string;
  api?: AgentSessionApi | null;
}

export interface HeldDeferralContext {
  taskKey: string;
  env: Record<string, string | undefined>;
  dbPath: string;
  callerReports?: boolean;
}

/** First line of a failure reason, without credentials or local paths, bounded. */
export function shortReason(reason: string | undefined): string {
  const line = redactText(reason ?? "")
    .trim()
    .split(/\r?\n/)[0]!
    .replace(LOCAL_PATH, "<path>");
  if (!line) return "see the DevIntern run log";
  return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS)}…` : line;
}

/** The pending agent session this run was delegated through, if any. */
function pendingSession(
  store: AgentSessionStore,
  run: ActiveRunContext,
  env: Record<string, string | undefined>,
): AgentSession | null {
  // Estimations, error fixes, and ad-hoc tasks are not the delegated work.
  if (env.TASK_TRACKER !== "linear" || !run.taskKey || run.origin !== "task") return null;
  return store.pendingForTask(run.taskKey, env.DEVINTERN_WORKSPACE_TEAM ?? "");
}

/** The pending session that delegated the active run's issue, if any. */
function activeDelegation(deps: AgentSessionReportDeps): AgentSession | null {
  const run = getActiveRunContext();
  const env = deps.env ?? process.env;
  if (!run || env.TASK_TRACKER !== "linear") return null;
  let store: AgentSessionStore | undefined;
  try {
    store = new AgentSessionStore(deps.dbPath);
    return pendingSession(store, run, env);
  } catch (error) {
    console.warn(`⚠️  Could not read the Linear agent session: ${(error as Error).message}`);
    return null;
  } finally {
    store?.close();
  }
}

/** Whether the active run implements an issue delegated to DevIntern in Linear. */
export function isDelegatedRun(deps: AgentSessionReportDeps = {}): boolean {
  return activeDelegation(deps) !== null;
}

/** What Linear sent with the session that delegated the active run's issue. */
export function delegatedRunContext(
  deps: AgentSessionReportDeps = {},
): AgentSessionContext | undefined {
  return activeDelegation(deps)?.context;
}

/** Run `report` for the pending session of a tracker run, if there is one. */
async function withSession(
  run: ActiveRunContext,
  deps: AgentSessionReportDeps,
  report: (session: AgentSession, api: AgentSessionApi, store: AgentSessionStore) => Promise<void>,
): Promise<void> {
  const env = deps.env ?? process.env;
  // Checked before opening the state database, which other trackers do not need.
  if (env.TASK_TRACKER !== "linear") return;
  let store: AgentSessionStore | undefined;
  try {
    store = new AgentSessionStore(deps.dbPath);
    const session = pendingSession(store, run, env);
    if (!session) return;
    const api = deps.api === undefined ? createAgentSessionApi(env) : deps.api;
    if (api) await report(session, api, store);
  } catch (error) {
    console.warn(`⚠️  Could not update the Linear agent session: ${(error as Error).message}`);
  } finally {
    store?.close();
  }
}

/** The agent is about to implement the delegated issue. */
export async function reportAgentSessionStarted(deps: AgentSessionReportDeps = {}): Promise<void> {
  const run = getActiveRunContext();
  if (!run) return;
  await withSession(run, deps, async (session, api, store) => {
    store.setRun(session.sessionId, run.id);
    await api.post(session.sessionId, {
      type: "action",
      action: "Implementing",
      parameter: session.taskKey,
    });
  });
}

function pullRequestUrl(runId: number, dbPath: string | undefined): string | undefined {
  const runs = new RunStore(dbPath);
  try {
    return runs.getRun(runId)?.prUrl;
  } finally {
    runs.close();
  }
}

/** Link the pull request from the session itself, next to the closing response. */
export async function reportAgentSessionPullRequest(
  url: string,
  label: string,
  deps: AgentSessionReportDeps = {},
): Promise<void> {
  const run = getActiveRunContext();
  if (!run) return;
  await withSession(run, deps, async (session, api) => {
    await api.setExternalUrls(session.sessionId, [{ label, url }]);
  });
}

/**
 * A run ended. A deferred run keeps the session open for its retry; a run
 * stopped by a worker shutdown says nothing, because it is retried too.
 */
export async function reportAgentSessionOutcome(
  run: ActiveRunContext,
  status: Exclude<RunStatus, "in_progress">,
  reason: string | undefined,
  deps: AgentSessionReportDeps = {},
): Promise<void> {
  if (isShuttingDown()) return;
  await withSession(run, deps, async (session, api, store) => {
    if (status === "deferred") {
      const body = `Paused: ${shortReason(reason)}. DevIntern will retry.`;
      if ((deps.env ?? process.env)[WORKER_REPORTS_DEFERRAL_ENV] === "1") {
        store.note(session.sessionId, `${DEFERRAL_HELD}${run.id}\n${body}`);
      } else if (store.note(session.sessionId, `${DEFERRAL_POSTED}${run.id}`)) {
        await api.post(session.sessionId, { type: "thought", body });
      }
      return;
    }
    // Settle first: a run is answered once, even when the post fails.
    store.settle(session.sessionId);
    const url = pullRequestUrl(run.id, deps.dbPath);
    const link = url ? `\n\nPull request: ${url}` : "";
    await api.post(
      session.sessionId,
      status === "succeeded"
        ? {
            type: "response",
            body: url
              ? `Done. Pull request: ${url}`
              : `Done without a pull request${reason ? `: ${shortReason(reason)}` : "."}`,
          }
        : {
            type: "error",
            body: `DevIntern could not finish this issue: ${shortReason(reason)}${link}`,
          },
    );
  });
}

/**
 * For the worker: run one task execution and, when it ends deferred, post the
 * thought its task runs held back. Once, however many agents failover started.
 *
 * @param env - The task runs' environment
 * @param callerReports - The caller posts the thought itself
 */
export async function reportingHeldDeferral<T>(
  { taskKey, env, dbPath, callerReports }: HeldDeferralContext,
  execute: () => Promise<T>,
): Promise<T> {
  // Without the state database there is no agent session to report into.
  if (callerReports || !existsSync(dbPath)) return execute();
  const withStore = <R>(read: (store: AgentSessionStore) => R): R | undefined => {
    let store: AgentSessionStore | undefined;
    try {
      store = new AgentSessionStore(dbPath);
      return read(store);
    } catch (error) {
      console.warn(`⚠️  Could not update the Linear agent session: ${(error as Error).message}`);
      return undefined;
    } finally {
      store?.close();
    }
  };
  const pending = (store: AgentSessionStore) =>
    store.pendingForTask(taskKey, env.DEVINTERN_WORKSPACE_TEAM ?? "");

  const before = withStore((store) => pending(store)?.note);
  const result = await execute();
  if (result !== "deferred") return result;
  const held = withStore((store) => {
    const session = pending(store);
    const body = heldDeferral(session?.note, before);
    if (!session || !body) return undefined;
    store.note(session.sessionId, `${DEFERRAL_POSTED}worker`);
    return { sessionId: session.sessionId, body };
  });
  // `post` never throws.
  if (held) {
    await createAgentSessionApi(env)?.post(held.sessionId, { type: "thought", body: held.body });
  }
  return result;
}
