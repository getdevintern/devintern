/**
 * Opening the assistant drawer from anywhere on the dashboard: an Ask button
 * starts a new page chat about its run, PR or automation, and a "chats about
 * this" link reopens a stored chat. The drawer (`AssistantLauncher`) listens;
 * pages only dispatch, so they never import the lazily loaded drawer.
 */

import type { SubjectContext } from "./assistant-context";

/** What to open: a new chat about a subject, a stored chat, or a new workspace chat. */
export type AssistantOpenRequest =
  | { kind: "ask"; context: SubjectContext }
  | { kind: "chat"; chatId: string }
  | { kind: "workspace" };

/** Which chat the drawer should show after an Ask or a chat link (`seq` re-triggers it). */
export interface ChatSelection {
  seq: number;
  /** A stored chat to reopen; absent: start a new chat. */
  chatId?: string;
}

const OPEN_EVENT = "devintern:assistant-open";

/** Open the drawer for `request`. */
export function openAssistant(request: AssistantOpenRequest): void {
  window.dispatchEvent(new CustomEvent<AssistantOpenRequest>(OPEN_EVENT, { detail: request }));
}

/** Listen for {@link openAssistant} calls; returns the unsubscribe function. */
export function onOpenAssistant(handler: (request: AssistantOpenRequest) => void): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<AssistantOpenRequest>).detail;
    if (detail) handler(detail);
  };
  window.addEventListener(OPEN_EVENT, listener);
  return () => window.removeEventListener(OPEN_EVENT, listener);
}
