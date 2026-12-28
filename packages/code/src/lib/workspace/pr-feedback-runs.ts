/** One feedback run at a time per PR, however many sources saw the feedback. */

import type { TaskExecutionResult } from "../acquirers/task-polling";
import { AGENT_PR_TRIGGER, mentionTriggerKey } from "../review/mention-trigger";
import type { FeedbackTrigger, MentionTrigger } from "../review/mention-trigger";

/** Address a PR's feedback; `trigger` is why the run starts, when known. */
export type AddressPr = (
  slug: string,
  prNumber: number,
  trigger?: FeedbackTrigger,
) => Promise<TaskExecutionResult>;

interface ActiveRuns {
  /** Feedback without a trigger arrived; any follow-up run satisfies it. */
  rerunRequested: boolean;
  /** New feedback arrived on the worker's own PR. */
  agentPrRequested: boolean;
  pendingMentions: MentionTrigger[];
  seenMentions: Set<string>;
  promise: Promise<TaskExecutionResult>;
}

/** Queue `trigger` behind the active run. */
function requestFollowUp(state: ActiveRuns, trigger: FeedbackTrigger | undefined): void {
  if (!trigger) {
    state.rerunRequested = true;
  } else if (trigger.kind === "agent_pr") {
    state.agentPrRequested = true;
  } else {
    const key = mentionTriggerKey(trigger);
    if (state.seenMentions.has(key)) return;
    state.seenMentions.add(key);
    state.pendingMentions.push(trigger);
  }
}

/** The next queued follow-up's trigger; clears the requests that run satisfies. */
function takeFollowUp(state: ActiveRuns): { trigger?: FeedbackTrigger } | undefined {
  const mention = state.pendingMentions.shift();
  if (!mention && !state.agentPrRequested && !state.rerunRequested) return undefined;
  state.rerunRequested = false;
  if (mention) return { trigger: mention };
  if (!state.agentPrRequested) return {};
  state.agentPrRequested = false;
  return { trigger: AGENT_PR_TRIGGER };
}

/**
 * Outcome of several runs in a row: a failure wins, else the last run that had
 * something to do. A follow-up that found nothing left (`"skipped"`) says
 * nothing about the run before it.
 */
function mergeOutcome(
  previous: TaskExecutionResult | undefined,
  next: TaskExecutionResult,
): TaskExecutionResult {
  if (previous === undefined) return next;
  if (previous === false || next === false) return false;
  return next === "skipped" ? previous : next;
}

/**
 * Serialize feedback handling per PR and collapse events received while a run
 * is active into one follow-up reconciliation. Relay, review polling, and
 * mention sweeping can all observe the same GitHub action; the follow-up run
 * re-fetches feedback after the active run has persisted its addressed marks.
 *
 * Mentions are never collapsed away: each distinct @mention that arrives
 * while a run is active gets its own follow-up run. A mention run also collects
 * the PR's requested changes, so it satisfies a rerun without a trigger, but it
 * leaves other inline comments alone: feedback on the worker's own PR keeps its
 * own follow-up, after the mentions.
 */
export function coalescePrFeedbackRuns(addressPr: AddressPr): AddressPr {
  const active = new Map<string, ActiveRuns>();

  return async (slug, prNumber, trigger) => {
    const key = `${slug.toLowerCase()}#${prNumber}`;
    const existing = active.get(key);
    if (existing) {
      requestFollowUp(existing, trigger);
      return existing.promise;
    }

    const mention = trigger && trigger.kind !== "agent_pr" ? trigger : undefined;
    const state: ActiveRuns = {
      rerunRequested: false,
      agentPrRequested: false,
      pendingMentions: [],
      seenMentions: new Set(mention ? [mentionTriggerKey(mention)] : []),
      promise: Promise.resolve(false),
    };
    state.promise = (async () => {
      try {
        let outcome: TaskExecutionResult | undefined;
        let next: { trigger?: FeedbackTrigger } | undefined = { trigger };
        while (next) {
          outcome = mergeOutcome(outcome, await addressPr(slug, prNumber, next.trigger));
          next = takeFollowUp(state);
        }
        return outcome ?? true;
      } finally {
        active.delete(key);
      }
    })();
    active.set(key, state);
    return state.promise;
  };
}
