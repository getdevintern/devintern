/**
 * Whether the Orchestrator pages can open the assistant on a plan. Both the
 * composer and "Ask about this plan" start a workspace chat (the one with the
 * plan tools), which the server only serves to `admin`.
 */

import { useAssistantStatus } from "@/components/assistant/use-assistant-status";
import { accessAllows, useAccess } from "@/lib/access";
import { isPaused, pausedMessage } from "@/lib/assistant-api";

export type PlanAssistant =
  /** `paused` is the usage-limit notice while the assistant takes no messages. */
  | { state: "ready"; paused: string | null }
  /** The status probe has not answered yet. */
  | { state: "checking" }
  /** Not served by this dashboard, or disabled. */
  | { state: "not-set-up"; reason: string }
  /** The status probe failed (network, server error); the next poll retries. */
  | { state: "unreachable"; reason: string }
  | { state: "no-access"; reason: string };

export function usePlanAssistant(): PlanAssistant {
  const me = useAccess();
  const { status, error, notServed } = useAssistantStatus(true);
  if (!accessAllows(me, "act")) {
    return { state: "no-access", reason: "You have read-only access from this device." };
  }
  if (!accessAllows(me, "admin")) {
    return {
      state: "no-access",
      reason: "Planning uses the workspace assistant, which needs admin access.",
    };
  }
  if (status?.enabled) {
    const { limitedUntil } = status;
    const paused = limitedUntil !== undefined && isPaused(status, Date.now());
    return { state: "ready", paused: paused ? pausedMessage(limitedUntil) : null };
  }
  if (status || notServed) return { state: "not-set-up", reason: "The assistant is not set up." };
  if (error) return { state: "unreachable", reason: "Could not reach the assistant." };
  return { state: "checking" };
}
