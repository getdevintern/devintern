/**
 * Relay handler for a reply in a Linear agent session (`task.prompted`).
 *
 * Envelopes carry references only, so the text is read from Linear. It is
 * applied to the issue's open pull request or GitLab merge request through the
 * same feedback pipeline review comments use. A reply that arrives while a run
 * is unfinished stays queued until the run has one.
 */

import { openBranchReader } from "../code-host/branch-reader";
import { LINEAR_ACTOR_PREFIX } from "../review/dashboard-feedback";
import type { DashboardFeedbackTrigger } from "../review/mention-trigger";
import type { AgentSessionPrompt } from "../state/agent-sessions";
import { cancelSessionPlan } from "../task/agent-session-plan";
import type { AgentSessionApi } from "../trackers/linear/agent-session";
import type { TaskClaim } from "../workspace/task-claims";
import type { RelayEnvelope } from "./acquirer";
import { connectSession, latestWorkRun } from "./delegation-types";
import type { DelegationHandlerOptions, DelegationSource } from "./delegation-types";
import { stoppedRunMessage } from "./stopped-run-outcome";

/** Clock skew allowed between a reply and its envelope timestamp. */
const PROMPT_MATCH_SLACK_MS = 60_000;
/** Window used when the envelope timestamp does not parse. */
const PROMPT_FALLBACK_WINDOW_MS = 15 * 60_000;

const GITHUB_PR_URL = /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/;
const GITLAB_MR_URL = /\/-\/merge_requests\/\d+/;

/** The newest open pull or merge request of a task that DevIntern can change. */
function openChange(options: DelegationHandlerOptions, taskKey: string, team: string) {
  const { addressPr, addressMr } = options;
  for (const { prUrl } of options.taskRuns(taskKey, team)) {
    if (!prUrl) continue;
    const match = GITHUB_PR_URL.exec(prUrl);
    if (match) {
      const slug = match[1]!;
      const prNumber = Number(match[2]);
      if (addressPr && options.isAgentPrOpen(slug, prNumber)) {
        const apply = (trigger: DashboardFeedbackTrigger) => addressPr(slug, prNumber, trigger);
        return { url: prUrl, apply };
      }
    } else if (addressMr && options.isAgentMrOpen(prUrl)) {
      const apply = (trigger: DashboardFeedbackTrigger) => addressMr(prUrl, trigger);
      return { url: prUrl, apply };
    }
  }
  return null;
}

/** What to tell a user whose reply cannot be applied to any pull or merge request. */
function nothingToChange(options: DelegationHandlerOptions, taskKey: string, team: string) {
  const url = options.taskRuns(taskKey, team).find((run) => run.prUrl)?.prUrl;
  if (url && !GITHUB_PR_URL.test(url) && !GITLAB_MR_URL.test(url)) {
    return (
      "DevIntern can apply replies to GitHub pull requests and GitLab merge requests only. " +
      `Comment on ${url} instead.`
    );
  }
  return (
    `DevIntern has no active run or open pull request for ${taskKey} that it can change. ` +
    "Delegate the issue to DevIntern to have it implemented; once its pull request or merge " +
    "request is open, reply here with the changes you want."
  );
}

export function createSessionReplyHandlers(options: DelegationHandlerOptions) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const applying = new Set<string>();

  const sendToChange = async (api: AgentSessionApi, prompt: AgentSessionPrompt): Promise<void> => {
    const { activityId, sessionId, taskKey, team } = prompt;
    const change = openChange(options, taskKey, team);
    if (!change) {
      store.finishPrompt(activityId);
      await api.post(sessionId, {
        type: "elicitation",
        body: nothingToChange(options, taskKey, team),
      });
      return;
    }
    if (store.notePrompt(activityId, "applying")) {
      await api.post(sessionId, { type: "thought", body: `Applying your reply to ${change.url}` });
    }
    const result = await change.apply({
      kind: "dashboard",
      proposalId: `linear-${activityId}`,
      body: prompt.body,
      actor: `${LINEAR_ACTOR_PREFIX}${prompt.author ?? "a Linear user"}`,
    });
    // Not started or cut short: stays queued for the next retry.
    if (result === "deferred" || result === "interrupted" || result === "waiting") return;
    store.finishPrompt(activityId);
    await api.post(
      sessionId,
      result === false
        ? { type: "error", body: `DevIntern could not apply your reply to ${change.url}` }
        : { type: "response", body: `Handled your reply on ${change.url}` },
    );
  };

  /** Apply one queued reply, once no run is ahead of it. */
  const applyPrompt = async (prompt: AgentSessionPrompt): Promise<void> => {
    const { activityId, sessionId, taskKey, team } = prompt;
    if (applying.has(activityId)) return;
    const connection = connectSession(options, team || undefined);
    if (!connection) return;
    const { source, api } = connection;
    applying.add(activityId);
    try {
      const unfinished =
        source.activeRun?.(taskKey) !== undefined ||
        latestWorkRun(options, taskKey, team)?.status === "in_progress" ||
        store.pendingForTask(taskKey, team) !== null;
      if (!unfinished) {
        await sendToChange(api, prompt);
      } else if (store.notePrompt(activityId, "queued")) {
        await api.post(sessionId, {
          type: "thought",
          body: "A run for this issue is not finished. DevIntern applies your reply to its pull request afterwards.",
        });
      }
    } catch (error) {
      console.warn(`⚠️  [relay] reply on ${taskKey} not applied: ${(error as Error).message}`);
    } finally {
      applying.delete(activityId);
    }
  };

  /** What a stop request leaves running, in the words the user gets back. */
  const stopOutcome = (source: DelegationSource, { taskKey, team }: AgentSessionPrompt) => {
    const claim = source.activeRun?.(taskKey);
    if (claim?.started || latestWorkRun(options, taskKey, team)?.status === "in_progress") {
      return "DevIntern cannot stop this run from this session; it will finish.";
    }
    const queuedElsewhere =
      (claim && !claim.source.startsWith("delegation:")) || source.heldTaskKeys?.().has(taskKey);
    return queuedElsewhere
      ? "This session is stopped, but the issue is also queued by the task query or a retry. " +
          "That run is not cancelled."
      : "Stopped. Nothing further is queued for this session.";
  };

  /** What a stopped run leaves behind. */
  const stoppedOutcome = ({ taskKey, team }: AgentSessionPrompt, run: TaskClaim["run"]) =>
    stoppedRunMessage(options.taskRuns(taskKey, team), run?.startedAt, {
      openReader: run && (() => openBranchReader(run.remote, run.env)),
      recordFound: options.recordStoppedRunChange,
    });

  /** A user asked the agent to stop: drop what has not started, halt what has. */
  const stop = async (
    { source, api }: { source: DelegationSource; api: AgentSessionApi },
    prompt: AgentSessionPrompt,
  ): Promise<void> => {
    const claim = source.activeRun?.(prompt.taskKey);
    // Only a pending session owns the running task: a replaced or answered one does not.
    const running = store.get(prompt.sessionId)?.status === "pending" && claim?.stop;
    // Settling is what cancels a queued delegated run, and mutes a running one.
    store.settle(prompt.sessionId);
    for (const queued of store.listQueuedPrompts()) {
      if (queued.sessionId === prompt.sessionId) store.finishPrompt(queued.activityId);
    }
    if (running) {
      claim.stop!();
      // The answer says what was left behind, so wait for the process to be gone.
      await claim.released;
    }
    await cancelSessionPlan(store, api, prompt.sessionId);
    const body = running ? await stoppedOutcome(prompt, claim.run) : stopOutcome(source, prompt);
    await api.post(prompt.sessionId, { type: "response", body });
  };

  return {
    /** @throws When Linear cannot be read, so the relay redelivers. */
    async promptTask(envelope: RelayEnvelope): Promise<void> {
      const { task, agentSession } = envelope.ref;
      if (envelope.source !== "linear" || !task || !agentSession) return;
      const connection = connectSession(options, envelope.team);
      if (!connection) {
        if (options.verbose) console.log(`   [relay] ignoring reply on ${task}: no Linear OAuth`);
        return;
      }
      const delivered = Date.parse(envelope.ts);
      const earliest = Number.isNaN(delivered)
        ? now() - PROMPT_FALLBACK_WINDOW_MS
        : delivered - PROMPT_MATCH_SLACK_MS;
      for (const message of await connection.api.prompts(agentSession)) {
        if (Date.parse(message.createdAt) < earliest) continue;
        const prompt: AgentSessionPrompt = {
          activityId: message.id,
          sessionId: agentSession,
          taskKey: task,
          team: connection.source.team,
          body: message.body,
          ...(message.author ? { author: message.author } : {}),
        };
        if (!store.queuePrompt(prompt)) continue;
        if (message.signal === "stop") {
          store.finishPrompt(message.id);
          await stop(connection, prompt);
        } else {
          await applyPrompt(prompt);
        }
      }
    },

    /** Replies still waiting for a run or a free slot. */
    retryReplies: (): Array<Promise<void>> => store.listQueuedPrompts().map(applyPrompt),
  };
}
