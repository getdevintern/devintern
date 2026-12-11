/**
 * Opening the assistant drawer from anywhere on the dashboard: an Ask button
 * starts a new page chat about its run, PR or automation, and a "chats about
 * this" link reopens a stored chat. The drawer (`AssistantLauncher`) listens;
 * pages only dispatch, so they never import the lazily loaded drawer.
 */

import type { AssistantContext, SubjectContext } from "./assistant-context";

/** What to open: a new chat about a subject, a stored chat, or a new workspace chat. */
export type AssistantOpenRequest =
  /** `draft` pre-fills the composer (for example a quoted suggestion). */
  | { kind: "ask"; context: SubjectContext; draft?: string }
  | { kind: "chat"; chatId: string }
  /**
   * `pageContext` is the page the workspace chat is about (shown as its chip).
   * `send` sends `draft` as the new chat's first message instead of only
   * pre-filling the composer.
   */
  | {
      kind: "workspace";
      pageContext?: AssistantContext;
      draft?: string;
      send?: boolean;
      /** Files that go with `draft`. */
      files?: File[];
    };

/** Text to put in the composer of the chat the drawer opens (`seq` re-triggers it). */
export interface ComposerDraft {
  seq: number;
  text: string;
  /** Send it right away (the page's own button was the confirmation). */
  send?: boolean;
  files?: File[];
}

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
