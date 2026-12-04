/**
 * Page-side entry points to the assistant: the Ask button on runs, PRs and
 * automations, which opens a new chat about that subject, and the list of
 * chats already about it, each reopening in the drawer. Both only dispatch
 * through `openAssistant`, so they never load the drawer's code.
 *
 * Page chats need the worker's page-chat level (`admin` unless
 * `page_chat_level = "act"`): below it the Ask button is hidden, and the chat
 * lists (which the server refuses) are neither fetched nor shown.
 */

import { useEffect, useRef, useState } from "react";
import { MessageSquare, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { usePageChatAllowed } from "@/lib/access";
import { fetchChats, fetchPrChats, groupPrChats } from "@/lib/assistant-api";
import type { ChatSummary } from "@/lib/assistant-api";
import { openAssistant } from "@/lib/assistant-bus";
import { contextLabel, subjectQuery } from "@/lib/assistant-context";
import type { SubjectContext } from "@/lib/assistant-context";
import { formatAge } from "@/lib/utils";

/** Opens a new assistant chat about `context`; hidden below the page-chat level. */
export function AskButton({
  context,
  className,
  compact = false,
}: {
  context: SubjectContext;
  className?: string;
  /** Icon-sized, for table rows. */
  compact?: boolean;
}) {
  if (!usePageChatAllowed()) return null;
  const label = `Ask the assistant about ${contextLabel(context)}`;
  return (
    <Button
      type="button"
      variant="outline"
      size={compact ? "xs" : "sm"}
      className={className}
      title={label}
      aria-label={label}
      data-testid="ask-assistant"
      onClick={() => openAssistant({ kind: "ask", context })}
    >
      <Sparkles aria-hidden="true" />
      Ask
    </Button>
  );
}

/** Noun for "N chats about this …". */
function subjectNoun(context: SubjectContext): string {
  switch (context.kind) {
    case "run":
      return "run";
    case "pr":
      return "PR";
    case "automation":
      return "automation";
  }
}

/** Chats about `context`, loaded once; [] when none, and not fetched below the page-chat level. */
function useSubjectChats(context: SubjectContext): ChatSummary[] {
  const allowed = usePageChatAllowed();
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const latest = useRef(context);
  latest.current = context;
  // Refetch only when the subject changes, not on every new context object.
  const key = subjectQuery(context);
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    fetchChats(latest.current)
      .then((list) => !cancelled && setChats(list))
      .catch(() => !cancelled && setChats([]));
    return () => {
      cancelled = true;
    };
  }, [key, allowed]);
  return allowed ? chats : [];
}

/**
 * Every PR chat, fetched once for a whole PR list and grouped per PR (see
 * `prChatKey`), instead of one request per row. Not fetched below `act`.
 */
export function usePrChats(): Map<string, ChatSummary[]> {
  const allowed = usePageChatAllowed();
  const [groups, setGroups] = useState<Map<string, ChatSummary[]>>(() => new Map());
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    fetchPrChats()
      .then((list) => !cancelled && setGroups(groupPrChats(list)))
      .catch(() => !cancelled && setGroups(new Map()));
    return () => {
      cancelled = true;
    };
  }, [allowed]);
  return allowed ? groups : EMPTY_GROUPS;
}

const EMPTY_GROUPS = new Map<string, ChatSummary[]>();

/** "2 chats about this run" with a link to reopen each (also used by tests with fixed data). */
export function SubjectChatList({
  context,
  chats,
  compact = false,
  now = Date.now(),
}: {
  context: SubjectContext;
  chats: ChatSummary[];
  compact?: boolean;
  now?: number;
}) {
  if (chats.length === 0) return null;
  const heading = `${chats.length} chat${chats.length === 1 ? "" : "s"} about this ${subjectNoun(context)}`;
  const items = (
    <ul className="space-y-1" aria-label={heading}>
      {chats.map((chat) => (
        <li key={chat.id}>
          <button
            type="button"
            className="inline-flex max-w-full items-center gap-1.5 text-left text-xs text-primary underline-offset-2 hover:underline"
            onClick={() => openAssistant({ kind: "chat", chatId: chat.id })}
          >
            <MessageSquare className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{chat.title || "Untitled chat"}</span>
            <span className="shrink-0 text-subtle-foreground tabular-nums">
              {formatAge(chat.updatedAt, now)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
  if (compact) {
    return (
      <details className="text-xs" data-testid="subject-chats">
        <summary className="cursor-pointer text-muted-foreground">
          {chats.length} chat{chats.length === 1 ? "" : "s"}
        </summary>
        <div className="mt-1">{items}</div>
      </details>
    );
  }
  return (
    <section className="space-y-1.5" data-testid="subject-chats">
      <p className="text-xs font-medium text-muted-foreground">{heading}</p>
      {items}
    </section>
  );
}

/** The chats about `context`, fetched from the server. */
export function SubjectChats({
  context,
  compact = false,
}: {
  context: SubjectContext;
  compact?: boolean;
}) {
  const chats = useSubjectChats(context);
  return <SubjectChatList context={context} chats={chats} compact={compact} />;
}
