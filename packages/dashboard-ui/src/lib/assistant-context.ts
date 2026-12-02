/**
 * Page context for the assistant: opening the drawer from a run, an
 * automation, or the Workspace view pre-fills a chip naming that page.
 *
 * Wire shape: the first user message of a chat carries the chip in its
 * metadata; the message text stays what the user typed:
 *
 * ```json
 * {
 *   "role": "user",
 *   "parts": [{ "type": "text", "text": "Why did this fail?" }],
 *   "metadata": {
 *     "context": { "kind": "run", "runId": 42 },
 *     "contextPrefix": "[Context: run 42]"
 *   }
 * }
 * ```
 *
 * `context` is one of `{ kind: "run", runId: number }`,
 * `{ kind: "automation", automationId: string }`, or `{ kind: "workspace" }`.
 * `contextPrefix` is the same thing as one line of text, ready for the server
 * to prepend to the turn's prompt.
 */

import type { Route } from "./routes";

export type AssistantContext =
  | { kind: "run"; runId: number }
  | { kind: "automation"; automationId: string }
  | { kind: "workspace" };

/** Metadata of a user message sent from the drawer. */
export interface AssistantMessageMetadata {
  context?: AssistantContext;
  contextPrefix?: string;
}

/** The context a page offers, or null for pages without one. */
export function contextFromRoute(route: Route): AssistantContext | null {
  switch (route.view) {
    case "run":
      return { kind: "run", runId: route.id };
    case "automation":
      return { kind: "automation", automationId: route.id };
    case "workspace":
      return { kind: "workspace" };
    default:
      return null;
  }
}

/** Chip label, e.g. "Run #42". */
export function contextLabel(context: AssistantContext): string {
  switch (context.kind) {
    case "run":
      return `Run #${context.runId}`;
    case "automation":
      return `Automation ${context.automationId}`;
    case "workspace":
      return "Workspace";
  }
}

/** One-line prompt prefix for the context, e.g. "[Context: run 42]". */
function contextPrefix(context: AssistantContext): string {
  switch (context.kind) {
    case "run":
      return `[Context: run ${context.runId}]`;
    case "automation":
      return `[Context: automation ${context.automationId}]`;
    case "workspace":
      return "[Context: workspace]";
  }
}

/** Metadata for the first message of a chat opened with a context chip. */
export function contextMetadata(context: AssistantContext): AssistantMessageMetadata {
  return { context, contextPrefix: contextPrefix(context) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The context in a stored message's metadata, if any. */
export function messageContext(metadata: unknown): AssistantContext | null {
  if (!isRecord(metadata) || !isRecord(metadata.context)) return null;
  const context = metadata.context;
  if (context.kind === "run" && typeof context.runId === "number") {
    return { kind: "run", runId: context.runId };
  }
  if (context.kind === "automation" && typeof context.automationId === "string") {
    return { kind: "automation", automationId: context.automationId };
  }
  if (context.kind === "workspace") return { kind: "workspace" };
  return null;
}
