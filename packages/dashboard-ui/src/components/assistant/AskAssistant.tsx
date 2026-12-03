/**
 * Page-side entry points to the assistant: the Ask button on runs, PRs and
 * automations, which opens a new chat about that subject, and the list of
 * chats already about it, each reopening in the drawer. Both only dispatch
 * through `openAssistant`, so they never load the drawer's code.
 *
 * Page chats need `act`: below it the Ask button is hidden, and the chat
 * list (which the server refuses) shows nothing.
 */

import { useEffect, useRef, useState } from "react";
import { MessageSquare, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useAccessGate } from "@/lib/access";
import { fetchChats } from "@/lib/assistant-api";
import type { ChatSummary } from "@/lib/assistant-api";
import { openAssistant } from "@/lib/assistant-bus";
import { contextLabel, subjectQuery } from "@/lib/assistant-context";
import type { SubjectContext } from "@/lib/assistant-context";
import { formatAge } from "@/lib/utils";

/** Opens a new assistant chat about `context`; hidden below `act`. */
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
  const act = useAccessGate("act");
  if (!act.allowed) return null;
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

/** Chats about `context`, loaded once; [] when none or not allowed. */
function useSubjectChats(context: SubjectContext): ChatSummary[] {
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const latest = useRef(context);
  latest.current = context;
  // Refetch only when the subject changes, not on every new context object.
  const key = subjectQuery(context);
  useEffect(() => {
    let cancelled = false;
    fetchChats(latest.current)
      .then((list) => !cancelled && setChats(list))
      .catch(() => !cancelled && setChats([]));
    return () => {
      cancelled = true;
    };
  }, [key]);
  return chats;
}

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
