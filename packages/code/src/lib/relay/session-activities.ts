/**
 * The activities the delegation handlers post into Linear agent sessions, each
 * paired with the store update that keeps it from being posted twice.
 */

import type { AgentSessionStore } from "../state/agent-sessions";
import type { AgentSessionApi } from "../trackers/linear/agent-session";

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
      await api.post(sessionId, { type, body });
    },

    /** Post a progress note, unless it repeats the last one. */
    async progress(api: AgentSessionApi, sessionId: string, body: string): Promise<void> {
      if (store.note(sessionId, body)) await api.post(sessionId, { type: "thought", body });
    },

    /** Sessions a newer one replaced get no run report, so end them here. */
    async closeReplaced(api: AgentSessionApi, sessionIds: string[]): Promise<void> {
      for (const sessionId of sessionIds) {
        await api.post(sessionId, {
          type: "response",
          body: "DevIntern continues with this issue in a newer agent session.",
        });
      }
    },
  };
}
