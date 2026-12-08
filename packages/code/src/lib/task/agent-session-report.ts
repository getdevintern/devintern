/**
 * Report a task run into the Linear agent session that delegated its issue: a
 * plan, an `action` at each phase, the feasibility assessment as a `thought`,
 * then `response`, `error`, or `elicitation` when the run ends. Every function
 * is best-effort and never fails the run.
 */

import { existsSync } from "fs";

import { redactText } from "@devintern/utils";

import type { ClarityAssessment } from "../agent/clarity";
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
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { formatAssessmentThought, formatMissingDetails } from "./agent-session-assessment";
import { cancelSessionPlan, finishedPlan, planAt, writeSessionPlan } from "./agent-session-plan";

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

/** {@link withSession} for the active run, unless it is being shut down. */
async function withActiveSession(
  deps: AgentSessionReportDeps,
  report: Parameters<typeof withSession>[2],
): Promise<void> {
  const run = getActiveRunContext();
  if (run && !isShuttingDown()) await withSession(run, deps, report);
}

/** What a phase's action works on: the repository, else the issue. */
function workTarget(session: AgentSession, deps: AgentSessionReportDeps): string {
  return (deps.env ?? process.env)[WORKSPACE_REPO_ENV] || session.taskKey;
}

/** A run of the delegated issue began: show its plan from the first step. */
export async function reportAgentSessionRunStarted(
  deps: AgentSessionReportDeps = {},
): Promise<void> {
  await withActiveSession(deps, async (session, api, store) => {
    await writeSessionPlan(store, api, session.sessionId, planAt("check"));
  });
}

/** The feasibility assessment is running; the next activity replaces this one. */
export async function reportAgentSessionChecking(deps: AgentSessionReportDeps = {}): Promise<void> {
  await withActiveSession(deps, async (session, api) => {
    await api.post(session.sessionId, {
      type: "action",
      action: "Checking",
      parameter: session.taskKey,
      ephemeral: true,
    });
  });
}

/**
 * Share a feasibility assessment in the session.
 *
 * @returns Whether the session has it, so the issue needs no comment
 */
export async function reportAgentSessionAssessment(
  assessment: ClarityAssessment,
  deps: AgentSessionReportDeps = {},
): Promise<boolean> {
  let shared = false;
  await withActiveSession(deps, async (session, api) => {
    const verdict = assessment.isImplementable ? "Ready" : "Not ready";
    await api.post(session.sessionId, {
      type: "action",
      action: "Checking",
      parameter: session.taskKey,
      result: `${verdict} (clarity ${assessment.clarityScore}/10)`,
    });
    const body = formatAssessmentThought(assessment);
    shared = (await api.post(session.sessionId, { type: "thought", body })) !== false;
  });
  return shared;
}

/**
 * The assessment produced no verdict; implementation continues.
 *
 * @returns Like {@link reportAgentSessionAssessment}
 */
export async function reportAgentSessionUnassessed(
  deps: AgentSessionReportDeps = {},
): Promise<boolean> {
  let shared = false;
  await withActiveSession(deps, async (session, api) => {
    const body = "The feasibility assessment gave no result. Continuing with implementation.";
    shared = (await api.post(session.sessionId, { type: "thought", body })) !== false;
  });
  return shared;
}

/**
 * The issue is not ready: ask for what is missing, which ends the session, so
 * the run's outcome adds no error after the question.
 *
 * @returns False when a session's question did not post, so the caller must put
 *   the missing details elsewhere
 */
export async function reportAgentSessionNeedsDetails(
  assessment: ClarityAssessment,
  deps: AgentSessionReportDeps = {},
): Promise<boolean> {
  let lost = false;
  await withActiveSession(deps, async (session, api, store) => {
    lost = true;
    store.settle(session.sessionId);
    await cancelSessionPlan(store, api, session.sessionId);
    const body = formatMissingDetails(session.taskKey, assessment);
    lost = (await api.post(session.sessionId, { type: "elicitation", body })) === false;
  });
  return !lost;
}

/** The agent is about to implement the delegated issue. */
export async function reportAgentSessionStarted(deps: AgentSessionReportDeps = {}): Promise<void> {
  const run = getActiveRunContext();
  if (!run) return;
  await withSession(run, deps, async (session, api, store) => {
    store.setRun(session.sessionId, run.id);
    await writeSessionPlan(store, api, session.sessionId, planAt("implement"));
    await api.post(session.sessionId, {
      type: "action",
      action: "Implementing",
      parameter: workTarget(session, deps),
    });
  });
}

/** The work is committed; the branch is about to be pushed for review. */
export async function reportAgentSessionOpeningPullRequest(
  deps: AgentSessionReportDeps = {},
): Promise<void> {
  await withActiveSession(deps, async (session, api, store) => {
    await writeSessionPlan(store, api, session.sessionId, planAt("pullRequest"));
    await api.post(session.sessionId, {
      type: "action",
      action: "Opening pull request",
      parameter: workTarget(session, deps),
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
    if (session.plan) {
      const plan = finishedPlan(session.plan, status === "succeeded", Boolean(url));
      await writeSessionPlan(store, api, session.sessionId, plan);
    }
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
