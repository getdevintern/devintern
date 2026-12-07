/**
 * The assistant drawer: a right-side panel over the dashboard. Loaded lazily
 * (see `AssistantLauncher`) and kept mounted once opened, so a reply keeps
 * streaming and the draft survives while the panel is closed.
 *
 * It reads the assistant status first: disabled shows an explanation instead
 * of the chat, paused disables the input. The current chat's id is kept in
 * localStorage and its stored messages are loaded before the chat mounts.
 *
 * A chat is a workspace chat (needs admin) or a page chat (needs the page-chat
 * level) about one run, PR or automation, or for planning from the Orchestrator
 * without admin, fixed by its first message: an Ask button opens
 * a new chat whose chip is its subject. "Chats" lists earlier chats with a
 * subject badge.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { UIMessage } from "ai";
import { History, Loader2, SquarePen, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { accessAllows, pageChatLevelOf, useAccess } from "@/lib/access";
import { fetchChat, isPaused, pausedMessage, sandboxLabel } from "@/lib/assistant-api";
import type { AssistantStatus, ChatKind, ChatSummary } from "@/lib/assistant-api";
import type { ChatSelection, ComposerDraft } from "@/lib/assistant-bus";
import { isSubjectContext } from "@/lib/assistant-context";
import type { AssistantContext } from "@/lib/assistant-context";

import { AssistantChat } from "./AssistantChat";
import {
  AssistantDisabled,
  AssistantUnavailable,
  PageChatNeedsAccess,
  WorkspaceNeedsAdmin,
} from "./AssistantGate";
import { ChatList } from "./ChatList";
import { useAssistantStatus } from "./use-assistant-status";

const CHAT_ID_KEY = "devintern.assistant.chatId";

function newChatId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `chat-${Date.now().toString(36)}`;
}

function storedChatId(): string {
  try {
    const stored = window.localStorage.getItem(CHAT_ID_KEY);
    if (stored) return stored;
  } catch {
    // Storage can be unavailable (private mode); a fresh chat is fine.
  }
  return newChatId();
}

function storeChatId(id: string): void {
  try {
    window.localStorage.setItem(CHAT_ID_KEY, id);
  } catch {
    // See storedChatId.
  }
}

type History =
  | { state: "loading" }
  | { state: "ready"; messages: UIMessage[]; chat: ChatSummary | null }
  | { state: "error"; error: string };

function useChatHistory(chatId: string): [History, () => void] {
  const [history, setHistory] = useState<History>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setHistory({ state: "loading" });
    fetchChat(chatId)
      .then(({ messages, chat }) => !cancelled && setHistory({ state: "ready", messages, chat }))
      .catch(
        (cause: unknown) =>
          !cancelled &&
          setHistory({
            state: "error",
            error: cause instanceof Error ? cause.message : String(cause),
          }),
      );
    return () => {
      cancelled = true;
    };
  }, [chatId, attempt]);
  return [history, () => setAttempt((n) => n + 1)];
}

/** Re-render each minute while paused, so the input unlocks at the reset time. */
function usePausedNotice(status: AssistantStatus): string | null {
  const [now, setNow] = useState(() => Date.now());
  const paused = isPaused(status, now);
  useEffect(() => {
    if (!paused) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [paused]);
  return paused && status.limitedUntil !== undefined ? pausedMessage(status.limitedUntil) : null;
}

interface ChatSessionProps {
  chatId: string;
  status: AssistantStatus;
  context: AssistantContext | null;
  /** The chip is the subject of a new page chat (an Ask button opened the drawer). */
  asSubject: boolean;
  onClearContext: () => void;
  open: boolean;
  /** Text for the composer, from a Discuss button. */
  draft?: ComposerDraft | null;
  /** A `send` draft was taken over by the chat; it must not be sent again. */
  onDraftSent?: (held: boolean) => void;
}

/**
 * The kind of the chat on screen: the stored one, else what its first
 * message will make it (a subject chip from an Ask button, or an Orchestrator
 * context without admin: a page chat).
 */
export function displayedChatKind(
  stored: ChatSummary | null,
  context: AssistantContext | null,
  asSubject: boolean,
  admin = true,
): ChatKind {
  if (stored) return stored.kind;
  if (asSubject && isSubjectContext(context)) return "page";
  const orchestrator = context?.kind === "orchestrator" || context?.kind === "plan";
  return orchestrator && !admin ? "page" : "workspace";
}

function ChatSession({
  chatId,
  status,
  context,
  asSubject,
  onClearContext,
  open,
  draft,
  onDraftSent,
}: ChatSessionProps) {
  const [history, retry] = useChatHistory(chatId);
  const pausedNotice = usePausedNotice(status);
  const me = useAccess();
  // Sending clears the context chip; the new chat keeps the kind it started as.
  const startedFrom = useRef(context);
  if (history.state === "loading") return <PanelLoading />;
  if (history.state === "error")
    return <AssistantUnavailable error={history.error} onRetry={retry} />;
  const admin = accessAllows(me, "admin");
  const kind = displayedChatKind(
    history.chat,
    admin ? context : (context ?? startedFrom.current),
    asSubject,
    admin,
  );
  if (kind === "workspace" && !admin) return <WorkspaceNeedsAdmin />;
  if (kind === "page" && !accessAllows(me, pageChatLevelOf(me))) return <PageChatNeedsAccess />;
  return (
    <AssistantChat
      chatId={chatId}
      initialMessages={history.messages}
      pausedNotice={pausedNotice}
      context={context}
      asSubject={asSubject && !history.chat}
      kind={kind}
      onClearContext={onClearContext}
      autoFocus={open}
      draft={draft}
      onDraftSent={onDraftSent}
    />
  );
}

function PanelLoading() {
  return (
    <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
      <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
      Loading…
    </div>
  );
}

export interface AssistantPanelProps {
  open: boolean;
  onClose: () => void;
  context: AssistantContext | null;
  /** The chip is the subject of a new page chat (set by an Ask button). */
  asSubject?: boolean;
  /** A chat to switch to, requested by an Ask button or a chat link. */
  selection?: ChatSelection | null;
  /** Text to put in the composer of the chat that opens. */
  draft?: ComposerDraft | null;
  onClearContext: () => void;
}

export function AssistantPanelBody({
  open,
  context,
  asSubject = false,
  onClearContext,
  chatId,
  draft,
  onDraftSent,
}: Omit<AssistantPanelProps, "onClose" | "selection"> & {
  chatId: string;
  onDraftSent?: (held: boolean) => void;
}) {
  const { status, error, refresh } = useAssistantStatus(open);
  if (!status) {
    return error ? <AssistantUnavailable error={error} onRetry={refresh} /> : <PanelLoading />;
  }
  if (!status.enabled) return <AssistantDisabled status={status} />;
  return (
    <>
      {status.sandbox ? (
        <p
          className="border-b border-border px-4 py-1.5 text-xs text-muted-foreground"
          data-testid="assistant-sandbox"
        >
          {sandboxLabel(status.sandbox)}
        </p>
      ) : null}
      <ChatSession
        key={chatId}
        chatId={chatId}
        status={status}
        context={context}
        asSubject={asSubject}
        onClearContext={onClearContext}
        open={open}
        draft={draft}
        onDraftSent={onDraftSent}
      />
    </>
  );
}

export default function AssistantPanel({
  open,
  onClose,
  context,
  asSubject = false,
  selection = null,
  draft = null,
  onClearContext,
}: AssistantPanelProps) {
  const [chatId, setChatId] = useState(storedChatId);
  const [listing, setListing] = useState(false);

  useEffect(() => storeChatId(chatId), [chatId]);

  // An Ask button starts a new chat; a chat link reopens a stored one.
  const selectionSeq = selection?.seq;
  const selectedChat = selection?.chatId;
  // The chat the last selection opened: its draft belongs to that chat only.
  const [applied, setApplied] = useState<{ seq: number; chatId: string } | null>(null);
  useEffect(() => {
    if (selectionSeq === undefined) return;
    const id = selectedChat ?? newChatId();
    setChatId(id);
    setApplied({ seq: selectionSeq, chatId: id });
    setListing(false);
  }, [selectionSeq, selectedChat]);

  // Until the selection is applied the chat on screen is still the previous
  // one, which must not receive (or send) the new draft.
  const [taken, setTaken] = useState<{ seq: number; held: boolean } | null>(null);
  const draftApplies =
    selectionSeq === undefined || (applied?.seq === selectionSeq && applied.chatId === chatId);
  let chatDraft = draftApplies ? draft : null;
  if (chatDraft?.send && taken && taken.seq === selectionSeq) {
    // Sent: gone. Held by a usage limit: still unsent, so it refills the composer.
    chatDraft = taken.held ? { ...chatDraft, send: false } : null;
  }
  const onDraftSent = useCallback(
    (held: boolean) => {
      if (selectionSeq !== undefined) setTaken({ seq: selectionSeq, held });
    },
    [selectionSeq],
  );

  const startNewChat = useCallback(() => {
    setChatId(newChatId());
    setListing(false);
  }, []);
  const pickChat = useCallback((id: string) => {
    setChatId(id);
    setListing(false);
  }, []);

  // Escape closes the panel when focus is inside it.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.stopPropagation();
      onClose();
    }
  };

  return createPortal(
    <aside
      className="assistant-panel"
      data-open={open ? "true" : "false"}
      aria-label="Assistant"
      aria-hidden={!open}
      inert={!open}
      onKeyDown={onKeyDown}
    >
      <header className="flex items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="flex-1 text-sm font-semibold text-foreground">Assistant</h2>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-pressed={listing}
          onClick={() => setListing((current) => !current)}
          title="Earlier chats"
        >
          <History aria-hidden="true" />
          Chats
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={startNewChat}
          title="Start a new chat"
        >
          <SquarePen aria-hidden="true" />
          New chat
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close assistant"
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </header>
      {listing ? (
        <ChatList currentId={chatId} onPick={pickChat} />
      ) : (
        <AssistantPanelBody
          open={open}
          context={context}
          asSubject={asSubject}
          onClearContext={onClearContext}
          chatId={chatId}
          draft={chatDraft}
          onDraftSent={onDraftSent}
        />
      )}
    </aside>,
    document.body,
  );
}
