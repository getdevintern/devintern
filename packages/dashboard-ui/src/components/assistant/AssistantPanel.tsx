/**
 * The assistant drawer: a right-side panel over the dashboard. Loaded lazily
 * (see `AssistantLauncher`) and kept mounted once opened, so a reply keeps
 * streaming and the draft survives while the panel is closed.
 *
 * It reads the assistant status first: disabled shows an explanation instead
 * of the chat, paused disables the input. The current chat's id is kept in
 * localStorage and its stored messages are loaded before the chat mounts.
 */

import { useCallback, useEffect, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { UIMessage } from "ai";
import { Loader2, SquarePen, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { fetchChatHistory, isPaused, pausedMessage, sandboxLabel } from "@/lib/assistant-api";
import type { AssistantStatus } from "@/lib/assistant-api";
import type { AssistantContext } from "@/lib/assistant-context";

import { AssistantChat } from "./AssistantChat";
import { AssistantDisabled, AssistantUnavailable } from "./AssistantGate";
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
  | { state: "ready"; messages: UIMessage[] }
  | { state: "error"; error: string };

function useChatHistory(chatId: string): [History, () => void] {
  const [history, setHistory] = useState<History>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setHistory({ state: "loading" });
    fetchChatHistory(chatId)
      .then((messages) => !cancelled && setHistory({ state: "ready", messages }))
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
  onClearContext: () => void;
  open: boolean;
}

function ChatSession({ chatId, status, context, onClearContext, open }: ChatSessionProps) {
  const [history, retry] = useChatHistory(chatId);
  const pausedNotice = usePausedNotice(status);
  if (history.state === "loading") return <PanelLoading />;
  if (history.state === "error")
    return <AssistantUnavailable error={history.error} onRetry={retry} />;
  return (
    <AssistantChat
      chatId={chatId}
      initialMessages={history.messages}
      pausedNotice={pausedNotice}
      context={context}
      onClearContext={onClearContext}
      autoFocus={open}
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
  onClearContext: () => void;
}

export function AssistantPanelBody({
  open,
  context,
  onClearContext,
  chatId,
}: Omit<AssistantPanelProps, "onClose"> & { chatId: string }) {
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
        onClearContext={onClearContext}
        open={open}
      />
    </>
  );
}

export default function AssistantPanel({
  open,
  onClose,
  context,
  onClearContext,
}: AssistantPanelProps) {
  const [chatId, setChatId] = useState(storedChatId);

  useEffect(() => storeChatId(chatId), [chatId]);

  const startNewChat = useCallback(() => setChatId(newChatId()), []);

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
      <AssistantPanelBody
        open={open}
        context={context}
        onClearContext={onClearContext}
        chatId={chatId}
      />
    </aside>,
    document.body,
  );
}
