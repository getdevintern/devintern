/**
 * Parse the guidance and prompt context a `task.delegated` envelope may carry
 * from Linear's `created` agent session event. Both are optional: a relay that
 * does not forward them leaves the session without context.
 */

import type { AgentSessionContext } from "../state/agent-sessions";
import type { RelayEnvelope } from "./acquirer";

/** Longest guidance, and longest prompt context, handed to the coding agent. */
export const MAX_SESSION_CONTEXT_CHARS = 4_000;

function bounded(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_SESSION_CONTEXT_CHARS
    ? `${trimmed.slice(0, MAX_SESSION_CONTEXT_CHARS)}\n[truncated]`
    : trimmed;
}

/** Linear sends guidance as a list of `{ body }` rules; a plain string works too. */
function guidanceText(guidance: unknown): string {
  if (typeof guidance === "string") return guidance;
  if (!Array.isArray(guidance)) return "";
  return guidance
    .map((rule: unknown) => {
      const body = typeof rule === "object" && rule !== null && "body" in rule ? rule.body : "";
      return typeof body === "string" ? body.trim() : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export function parseSessionContext(
  envelope: Pick<RelayEnvelope, "guidance" | "promptContext">,
): AgentSessionContext | undefined {
  const guidance = bounded(guidanceText(envelope.guidance));
  const promptContext = bounded(
    typeof envelope.promptContext === "string" ? envelope.promptContext : "",
  );
  if (!guidance && !promptContext) return undefined;
  return { ...(guidance ? { guidance } : {}), ...(promptContext ? { promptContext } : {}) };
}
