/**
 * Report a task run into the Linear agent session that delegated its issue:
 * `action` when the agent starts, then `response` or `error` when the run
 * ends. Every function is best-effort and never fails the run.
 */

import { redactText } from "@devintern/utils";

import { isShuttingDown } from "../cli/shutdown-state";
import {
  AgentSessionStore,
  DEFERRAL_HELD,
  DEFERRAL_POSTED,
  WORKER_REPORTS_DEFERRAL_ENV,
} from "../state/agent-sessions";
import type { AgentSession } from "../state/agent-sessions";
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

/** First line of a failure reason, without credentials or local paths, bounded. */
export function shortReason(reason: string | undefined): string {
  const line = redactText(reason ?? "")
    .trim()
    .split(/\r?\n/)[0]!
    .replace(LOCAL_PATH, "<path>");
  if (!line) return "see the DevIntern run log";
  return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS)}…` : line;
}

/** Run `report` for the pending session of a tracker run, if there is one. */
async function withSession(
  run: ActiveRunContext,
  deps: AgentSessionReportDeps,
  report: (session: AgentSession, api: AgentSessionApi, store: AgentSessionStore) => Promise<void>,
): Promise<void> {
  const env = deps.env ?? process.env;
  // Estimations, error fixes, and ad-hoc tasks are not the delegated work.
  if (env.TASK_TRACKER !== "linear" || !run.taskKey) return;
  if (run.origin !== "task") return;
  let store: AgentSessionStore | undefined;
  try {
    store = new AgentSessionStore(deps.dbPath);
    const session = store.pendingForTask(run.taskKey, env.DEVINTERN_WORKSPACE_TEAM ?? "");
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
