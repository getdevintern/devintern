/**
 * The activities the delegation handlers post into Linear agent sessions, each
 * paired with the store update that keeps it from being posted twice.
 */

import { DEFERRAL_POSTED, heldDeferral } from "../state/agent-sessions";
import type { AgentSessionStore } from "../state/agent-sessions";
import { cancelSessionPlan } from "../task/agent-session-plan";
import type { AgentSessionApi } from "../trackers/linear/agent-session";

const DEFERRAL_BODIES = {
  claimed: "Another run holds this issue; DevIntern will retry.",
  no_agent:
    "No agent slot is free: no coding agent for this issue is available (usage limit or cooldown). " +
    "DevIntern will retry.",
  unknown: "DevIntern could not start a run yet; it will retry.",
};

export function createSessionActivities(store: AgentSessionStore) {
  return {
    /** Settle the session and post its final activity. */
    async answer(
      api: AgentSessionApi,
      sessionId: string,
      type: "response" | "error" | "elicitation",
      body: string,
    ): Promise<void> {
      store.settle(sessionId);
      // A run that stopped without reporting can leave a step under way.
      await cancelSessionPlan(store, api, sessionId);
      await api.post(sessionId, { type, body });
    },

    /** Post a progress note, unless it repeats the last one. */
    async progress(api: AgentSessionApi, sessionId: string, body: string): Promise<void> {
      if (store.note(sessionId, body)) await api.post(sessionId, { type: "thought", body });
    },

    /**
     * Post the one thought of a deferred attempt: what its run reported, else
     * why no run started.
     *
     * @param before - The session's note when the attempt began
     */
    async deferred(
      api: AgentSessionApi,
      sessionId: string,
      before: string | undefined,
      reason: "claimed" | "no_agent" | undefined,
    ): Promise<void> {
      const fromRun = heldDeferral(store.get(sessionId)?.note, before);
      store.note(sessionId, `${DEFERRAL_POSTED}worker`);
      const body = fromRun ?? DEFERRAL_BODIES[reason ?? "unknown"];
      await api.post(sessionId, { type: "thought", body });
    },

    /** Sessions a newer one replaced get no run report, so end them here. */
    async closeReplaced(api: AgentSessionApi, sessionIds: string[]): Promise<void> {
      for (const sessionId of sessionIds) {
        await cancelSessionPlan(store, api, sessionId);
        await api.post(sessionId, {
          type: "response",
          body: "DevIntern continues with this issue in a newer agent session.",
        });
      }
    },
  };
}
