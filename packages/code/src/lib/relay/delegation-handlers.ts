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
import type { AgentSession } from "../state/agent-sessions";
import { TaskNotFoundError } from "../../types/task-tracker";
import type { AgentSessionApi } from "../trackers/linear/agent-session";
import { toRoutableTask } from "../workspace/router";
import type { RelayEnvelope } from "./acquirer";
import { connectSession, latestWorkRun } from "./delegation-types";
import type { DelegationHandlerOptions, DelegationSource } from "./delegation-types";
import { createSessionReplyHandlers } from "./session-reply-handlers";

/** A delegation that still cannot start after this long is given up. */
export const DELEGATION_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export function createDelegationHandlers(options: DelegationHandlerOptions) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const running = new Set<string>();
  const replies = createSessionReplyHandlers(options);

  const pullRequestOf = ({ taskKey, team }: AgentSession) =>
    options.taskRuns(taskKey, team).find((run) => run.prUrl)?.prUrl;

  const answer = async (
    api: AgentSessionApi,
    sessionId: string,
    type: "response" | "error" | "elicitation",
    body: string,
  ) => {
    store.settle(sessionId);
    await api.post(sessionId, { type, body });
  };

  const progress = async (api: AgentSessionApi, sessionId: string, body: string) => {
    if (store.note(sessionId, body)) await api.post(sessionId, { type: "thought", body });
  };

  /** Turn a run result into the activity the run itself could not post. */
  const settleResult = async (
    api: AgentSessionApi,
    session: AgentSession,
    result: TaskPollOutcome,
  ) => {
    const { sessionId, taskKey, team } = session;
    // The run answered the session itself.
    if (store.get(sessionId)?.status !== "pending") return;
    if (result === "waiting") {
      await progress(api, sessionId, "Waiting for blocking issues; DevIntern starts after them.");
    } else if (result === "deferred") {
      await progress(api, sessionId, "Waiting for a free agent slot; DevIntern will retry.");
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
    // A mention opens a session too; only a delegated issue is implemented.
    if (!(await api.isDelegated(taskKey))) {
      await answer(
        api,
        sessionId,
        "elicitation",
        "DevIntern only starts work on issues delegated to it. Delegate this issue to have it " +
          "implemented.",
      );
      return;
    }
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
    const routable = toRoutableTask({
      key: task.key,
      labels: task.labels ?? [],
      components: task.components ?? [],
    });
    const result = await source.execute(taskKey, routable, {
      onUnrouted: (reason) => {
        unrouted = reason;
      },
      // A newer delegation of the issue takes the queued run over.
      isCancelled: () => !store.pendingForTask(taskKey, team),
    });
    if (!unrouted) return settleResult(api, session, result);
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

  /** No single source owns the delegation: say why, in the log and the session. */
  const refuseUnowned = async (envelope: RelayEnvelope, task: string, sessionId: string) => {
    const matches = options.sources(envelope.team);
    if (matches.length < 2) {
      console.warn(
        `⚠️  [relay] ignoring delegation of ${task}: no Linear OAuth connection for it. ` +
          "Run `devintern worker connect linear`.",
      );
      return;
    }
    const why =
      "several Linear teams are configured and the event names none of them. " +
      "Run `devintern worker connect linear --team <name>`.";
    console.warn(`⚠️  [relay] ignoring delegation of ${task}: ${why}`);
    const api = matches.map((source) => source.api()).find((candidate) => candidate !== null);
    if (!api || !store.open(sessionId, task, "", now())) return;
    await answer(api, sessionId, "error", `DevIntern cannot start ${task}: ${why}`);
  };

  return {
    /** Record the delegation and post the first activity. Never rejects. */
    async acknowledgeDelegation(envelope: RelayEnvelope): Promise<void> {
      const { task, agentSession } = envelope.ref;
      if (envelope.source !== "linear" || !task || !agentSession) return;
      try {
        const connection = connectSession(options, envelope.team);
        if (!connection) return await refuseUnowned(envelope, task, agentSession);
        if (!store.open(agentSession, task, connection.source.team, now())) return;
        await connection.api.post(agentSession, {
          type: "thought",
          body: `Picked up by DevIntern on ${options.workerLabel}; starting shortly.`,
        });
      } catch (error) {
        console.warn(
          `⚠️  [relay] could not acknowledge delegation of ${task}: ${(error as Error).message}`,
        );
      }
    },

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
