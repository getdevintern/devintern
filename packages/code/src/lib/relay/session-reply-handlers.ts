/**
 * Relay handler for a reply in a Linear agent session (`task.prompted`).
 *
 * Envelopes carry references only, so the text is read from Linear. It is
 * applied to the issue's open pull request through the same feedback pipeline
 * an @mention uses. A reply that arrives while a run is unfinished stays
 * queued until the run has a pull request.
 */

import { LINEAR_ACTOR_PREFIX } from "../review/dashboard-feedback";
import type { AgentSessionPrompt } from "../state/agent-sessions";
import type { AgentSessionApi } from "../trackers/linear/agent-session";
import type { RelayEnvelope } from "./acquirer";
import { connectSession } from "./delegation-types";
import type { DelegationHandlerOptions } from "./delegation-types";

/** Clock skew allowed between a reply and its envelope timestamp. */
const PROMPT_MATCH_SLACK_MS = 60_000;
/** Window used when the envelope timestamp does not parse. */
const PROMPT_FALLBACK_WINDOW_MS = 15 * 60_000;

/** The open GitHub pull request of a task's newest run, if DevIntern can change it. */
function openPullRequest(options: DelegationHandlerOptions, url: string | undefined) {
  const match = /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url ?? "");
  if (!url || !match) return null;
  const pr = { url, slug: match[1]!, prNumber: Number(match[2]) };
  return options.isAgentPrOpen(pr.slug, pr.prNumber) ? pr : null;
}

export function createSessionReplyHandlers(options: DelegationHandlerOptions) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const applying = new Set<string>();

  const sendToPullRequest = async (
    api: AgentSessionApi,
    prompt: AgentSessionPrompt,
    url: string | undefined,
  ): Promise<void> => {
    const { activityId, sessionId, taskKey } = prompt;
    const pr = openPullRequest(options, url);
    if (!pr || !options.addressPr) {
      store.finishPrompt(activityId);
      await api.post(sessionId, {
        type: "elicitation",
        body:
          `DevIntern has no active run or open pull request for ${taskKey} that it can change. ` +
          "Delegate the issue to DevIntern to have it implemented; once its GitHub pull request " +
          "is open, reply here with the changes you want.",
      });
      return;
    }
    if (store.notePrompt(activityId, "applying")) {
      await api.post(sessionId, { type: "thought", body: `Applying your reply to ${pr.url}` });
    }
    const result = await options.addressPr(pr.slug, pr.prNumber, {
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
        ? { type: "error", body: `DevIntern could not apply your reply to ${pr.url}` }
        : { type: "response", body: `Handled your reply on ${pr.url}` },
    );
  };

  /** Apply one queued reply, once no run is ahead of it. */
  const applyPrompt = async (prompt: AgentSessionPrompt): Promise<void> => {
    const { activityId, sessionId, taskKey } = prompt;
    if (applying.has(activityId)) return;
    const api = connectSession(options, prompt.team || undefined)?.api;
    if (!api) return;
    applying.add(activityId);
    try {
      const run = options.latestRun(taskKey);
      if (run?.status !== "in_progress" && !store.pendingForTask(taskKey, prompt.team)) {
        await sendToPullRequest(api, prompt, run?.prUrl);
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

  /** A user asked the agent to stop: drop what has not started. */
  const stop = async (api: AgentSessionApi, prompt: AgentSessionPrompt): Promise<void> => {
    store.settle(prompt.sessionId);
    for (const queued of store.listQueuedPrompts()) {
      if (queued.sessionId === prompt.sessionId) store.finishPrompt(queued.activityId);
    }
    const inProgress = options.latestRun(prompt.taskKey)?.status === "in_progress";
    await api.post(prompt.sessionId, {
      type: "response",
      body: inProgress
        ? "A run that already started cannot be stopped from Linear and will finish."
        : "Stopped. Nothing further is queued for this session.",
    });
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
          await stop(connection.api, prompt);
        } else {
          await applyPrompt(prompt);
        }
      }
    },

    /** Replies still waiting for a run or a free slot. */
    retryReplies: (): Array<Promise<void>> => store.listQueuedPrompts().map(applyPrompt),
  };
}
