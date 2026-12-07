/**
 * The drawer's list of earlier chats, most recent first. Page chats carry a
 * badge naming their run, PR or automation; the server lists only the chats
 * this device may open (workspace chats need admin).
 */

import { useEffect, useState } from "react";
import { Loader2, MessageSquare } from "lucide-react";

import { fetchChats, subjectBadge } from "@/lib/assistant-api";
import type { ChatSummary } from "@/lib/assistant-api";
import { cn, formatAge } from "@/lib/utils";

/** The badge on a chat row: its subject, "Plans" (a plan chat), or "Workspace". */
export function ChatBadge({ chat }: { chat: ChatSummary }) {
  const page = chat.kind === "page" && chat.subject;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-1.5 py-px text-[0.625rem] font-medium",
        page
          ? "border-info-border bg-info-subtle text-info"
          : "border-neutral-border bg-neutral-subtle text-neutral",
      )}
      data-testid="chat-subject-badge"
    >
      {page && chat.subject
        ? subjectBadge(chat.subject)
        : chat.kind === "page"
          ? "Plans"
          : "Workspace"}
    </span>
  );
}

/** The rows of a chat list (also used by tests with fixed data). */
export function ChatRows({
  chats,
  currentId,
  onPick,
  now = Date.now(),
}: {
  chats: ChatSummary[];
  currentId: string;
  onPick: (chatId: string) => void;
  now?: number;
}) {
  if (chats.length === 0) {
    return <p className="px-4 py-6 text-center text-xs text-muted-foreground">No chats yet.</p>;
  }
  return (
    <ul className="divide-y divide-border" aria-label="Chats">
      {chats.map((chat) => (
        <li key={chat.id}>
          <button
            type="button"
            className={cn(
              "flex w-full items-center gap-2 px-4 py-2 text-left text-xs hover:bg-muted",
              chat.id === currentId && "bg-muted",
            )}
            aria-current={chat.id === currentId ? "true" : undefined}
            onClick={() => onPick(chat.id)}
          >
            <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-foreground">
              {chat.title || "Untitled chat"}
            </span>
            <ChatBadge chat={chat} />
            <span className="shrink-0 text-subtle-foreground tabular-nums">
              {formatAge(chat.updatedAt, now)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Earlier chats, loaded when the list opens. */
export function ChatList({
  currentId,
  onPick,
}: {
  currentId: string;
  onPick: (chatId: string) => void;
}) {
  const [chats, setChats] = useState<ChatSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchChats()
      .then((list) => !cancelled && setChats(list))
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, []);
  if (error) return <p className="px-4 py-6 text-xs text-danger">{error}</p>;
  if (!chats) {
    return (
      <div className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-muted-foreground">
        <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
        Loading chats…
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <ChatRows chats={chats} currentId={currentId} onPick={onPick} />
    </div>
  );
}
