/**
 * Relay handlers for Linear agent sessions: an issue delegated to the app
 * (`task.delegated`), plus replies (see `session-reply-handlers.ts`).
 *
 * A delegation is recorded in the agent session store and answered right away,
 * then run like a ready ticket without the query check. The run itself reports
 * `action` / `response` / `error`; these handlers cover everything that stops
 * before a run does. Work that cannot start yet stays pending and `drain`
 * retries it, because the poller never sees an issue that does not match the
 * task query.
 */

import type { TaskPollOutcome } from "../acquirers/task-polling";
import { DEFERRAL_POSTED } from "../state/agent-sessions";
import type { AgentSession } from "../state/agent-sessions";
import { TaskNotFoundError } from "../../types/task-tracker";
import type { AgentSessionApi } from "../trackers/linear/agent-session";
import { toRoutableTask } from "../workspace/router";
import type { RelayEnvelope } from "./acquirer";
import { publicReposOnlyMessage } from "../worker/repo-access";
import { connectSession, latestWorkRun } from "./delegation-types";
import type { DelegationHandlerOptions, DelegationSource } from "./delegation-types";
import { createSessionActivities } from "./session-activities";
import { createSessionIntake } from "./session-intake";
import { createSessionReplyHandlers } from "./session-reply-handlers";

/** A delegation that still cannot start after this long is given up. */
export const DELEGATION_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export function createDelegationHandlers(options: DelegationHandlerOptions) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const running = new Set<string>();
  const replies = createSessionReplyHandlers(options);
  const { answer, progress, deferred } = createSessionActivities(store);
  const { greet, acknowledgeDelegation } = createSessionIntake(options);

  const pullRequestOf = ({ taskKey, team }: AgentSession) =>
    options.taskRuns(taskKey, team).find((run) => run.prUrl)?.prUrl;

  /** Turn a run result into the activity the run itself could not post. */
  const settleResult = async (
    api: AgentSessionApi,
    session: AgentSession,
    result: TaskPollOutcome,
    attempted: { before?: string; reason?: "claimed" | "no_agent" | "repo_held"; repo?: string },
  ) => {
    const { sessionId, taskKey, team } = session;
    // The run answered the session itself.
    if (store.get(sessionId)?.status !== "pending") return;
    if (result === "waiting") {
      await progress(
        api,
        sessionId,
        attempted.reason === "repo_held"
          ? publicReposOnlyMessage(attempted.repo ?? "This repository")
          : "Waiting for blocking issues; DevIntern starts after them.",
      );
    } else if (result === "deferred") {
      const why = attempted.reason === "repo_held" ? undefined : attempted.reason;
      await deferred(api, sessionId, attempted.before, why);
    } else if (result === "skipped") {
      await answer(
        api,
        sessionId,
        "error",
        `The previous attempt reported ${taskKey} as incomplete and the issue has not changed. ` +
          "Update the description or add a comment, then delegate it again.",
      );
    } else if (result === false) {
      await answer(
        api,
        sessionId,
        "error",
        "The run stopped before it finished; see the DevIntern worker log.",
      );
    } else if (result === true) {
      const url = latestWorkRun(options, taskKey, team)?.prUrl;
      await answer(api, sessionId, "response", url ? `Done. Pull request: ${url}` : "Done.");
    }
    // "interrupted": the worker is stopping; retried after restart.
  };

  /** Run the delegated issue through the source's executor. */
  const start = async (source: DelegationSource, api: AgentSessionApi, session: AgentSession) => {
    const { sessionId, taskKey, team } = session;
    if (!(await greet(api, sessionId, taskKey))) return;
    const task = await source.getTask(taskKey);
    const actioned = await source.isTaskActionedUnchanged?.(taskKey, task.updated);
    // Stopped, or picked up by another path, while Linear was being read.
    if (store.get(sessionId)?.status !== "pending" || source.activeRun?.(taskKey)) return;
    if (actioned) {
      const url = pullRequestOf(session);
      await answer(
        api,
        sessionId,
        "response",
        url
          ? `DevIntern already opened a pull request for this issue: ${url}`
          : "DevIntern already handled this issue and it has not changed since.",
      );
      return;
    }
    console.log(`📌 [relay] ${taskKey} was delegated to DevIntern`);
    let unrouted: "ambiguous" | "unrouted" | undefined;
    let reason: "claimed" | "no_agent" | "repo_held" | undefined;
    let heldRepo: string | undefined;
    const before = store.get(sessionId)?.note;
    const routable = toRoutableTask({
      key: task.key,
      labels: task.labels ?? [],
      components: task.components ?? [],
    });
    const result = await source.execute(taskKey, routable, {
      onUnrouted: (reason) => {
        unrouted = reason;
      },
      onDeferred: (why, repo) => {
        reason = why;
        heldRepo = repo;
      },
      // A newer session of the issue takes the queued run over.
      isCancelled: () => !store.pendingForTask(taskKey, team),
    });
    if (!unrouted) {
      // A manual run's ticket lock stops the task process before it records a run.
      if (result === "deferred" && source.ticketLocked?.(taskKey)) reason ??= "claimed";
      return settleResult(api, session, result, { before, reason, repo: heldRepo });
    }
    await answer(
      api,
      sessionId,
      "error",
      unrouted === "ambiguous"
        ? "The routing rules match more than one repository for this issue."
        : "No routing rule matches this issue to a repository.",
    );
  };

  /** Try to run one pending delegation. */
  const attempt = async (sessionId: string): Promise<void> => {
    const session = store.get(sessionId);
    if (session?.status !== "pending" || running.has(sessionId)) return;
    const connection = connectSession(options, session.team || undefined);
    if (!connection) return;
    const { source, api } = connection;
    const { taskKey } = session;
    if (now() - session.createdAt > DELEGATION_MAX_AGE_MS) {
      await answer(api, sessionId, "error", "DevIntern could not start this issue within 7 days.");
      return;
    }
    // Another path is running it; that run reports into this session.
    if (source.heldTaskKeys?.().has(taskKey) || source.activeRun?.(taskKey)) return;
    if (latestWorkRun(options, taskKey, session.team)?.status === "in_progress") return;

    // Already told why it waits, and that still holds: not worth a retry yet.
    const stillBlocked = () => source.agentsExhausted?.(taskKey) || source.ticketLocked?.(taskKey);
    if (session.note?.startsWith(DEFERRAL_POSTED) && stillBlocked()) return;

    running.add(sessionId);
    try {
      await start(source, api, session);
    } catch (error) {
      if (error instanceof TaskNotFoundError) {
        await answer(api, sessionId, "error", `DevIntern cannot read ${taskKey}.`);
        return;
      }
      // Transient (tracker or code-host outage): retried later.
      console.warn(`⚠️  [relay] delegated ${taskKey} not started: ${(error as Error).message}`);
    } finally {
      running.delete(sessionId);
    }
  };

  return {
    acknowledgeDelegation,

    async delegateTask(envelope: RelayEnvelope): Promise<void> {
      const { agentSession } = envelope.ref;
      if (envelope.source === "linear" && agentSession) await attempt(agentSession);
    },

    promptTask: replies.promptTask,

    /** Retry delegations and replies that are still waiting. */
    async drain(): Promise<void> {
      await Promise.allSettled([
        ...store.listPending().map((session) => attempt(session.sessionId)),
        ...replies.retryReplies(),
      ]);
    },
  };
}
