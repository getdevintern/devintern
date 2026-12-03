/**
 * The chat itself: `useChat` over `DefaultChatTransport` at
 * `/api/assistant/chat`, resuming an in-flight reply on mount, with starter
 * prompts, the context chip, stop, the error state, and proposal follow-ups.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import type { UIMessage } from "ai";
import { Sparkles } from "lucide-react";

import { Conversation, ConversationEmptyState } from "@/components/ai/conversation";
import { PromptInput } from "@/components/ai/prompt-input";
import { Suggestion, Suggestions } from "@/components/ai/suggestion";
import { Button } from "@/components/ui/button";
import { ASSISTANT_CHAT_URL, assistantFetch, stopChatTurn } from "@/lib/assistant-api";
import type { ProposalOutcome } from "@/lib/assistant-api";
import { contextLabel, contextMetadata } from "@/lib/assistant-context";
import type { AssistantContext } from "@/lib/assistant-context";
import type { Proposal } from "@/lib/assistant-proposals";

import { ContextChip } from "./ContextChip";
import { AssistantMessage } from "./MessageParts";
import { appliedFollowUp, outcomesFromMessages, ProposalStoreContext } from "./proposal-store";
import type { ProposalStore } from "./proposal-store";

/** Chips on an empty chat: common workspace setup, automation and troubleshooting asks. */
export const STARTER_PROMPTS = [
  "Add a weekly dependency-update automation",
  "Suggest automations for my repositories",
  "Add a new repository to my workspace",
  "Connect another task tracker",
  "Route frontend tickets to a different repo",
  "Why wasn't my last task picked up?",
] as const;

export interface AssistantChatProps {
  chatId: string;
  initialMessages: UIMessage[];
  /** Set while the harness is paused by a usage limit: the notice to show. */
  pausedNotice: string | null;
  /** The page chip to attach to the next message, if any. */
  context: AssistantContext | null;
  onClearContext: () => void;
  /** Focus the input when this changes to true. */
  autoFocus?: boolean;
}

/** Grows whenever the visible conversation does, to keep it scrolled down. */
function contentSize(messages: UIMessage[]): string {
  const last = messages.at(-1);
  const lastSize =
    last?.parts.reduce((sum, part) => sum + ("text" in part ? part.text.length : 1), 0) ?? 0;
  return `${messages.length}:${last?.parts.length ?? 0}:${lastSize}`;
}

/**
 * Proposal outcomes, and the follow-up messages applies send back to the
 * agent. Outcomes start from what the messages already record, so a stored
 * chat's acted-on cards stay settled after a reload.
 */
function useProposalFollowUps(
  messages: UIMessage[],
  send: (text: string) => void,
  ready: boolean,
): ProposalStore {
  const [clicked, setClicked] = useState<Record<string, ProposalOutcome>>({});
  const persisted = useMemo(() => outcomesFromMessages(messages), [messages]);
  const outcomes = useMemo(() => ({ ...persisted, ...clicked }), [persisted, clicked]);
  const queue = useRef<string[]>([]);
  const readyRef = useRef(ready);
  readyRef.current = ready;

  const flush = useCallback(() => {
    const next = queue.current.shift();
    if (next !== undefined) send(next);
  }, [send]);

  useEffect(() => {
    if (ready) flush();
  }, [ready, flush]);

  return useMemo(
    () => ({
      outcomes,
      record: (proposalId, outcome) =>
        setClicked((current) => ({ ...current, [proposalId]: outcome })),
      onApplied: (proposal: Proposal, outcome: ProposalOutcome) => {
        const text = appliedFollowUp(proposal.proposalId, outcome);
        if (text === null) return;
        queue.current.push(text);
        // Mid-reply, the message waits until the reply finishes.
        if (readyRef.current) flush();
      },
    }),
    [outcomes, flush],
  );
}

export function AssistantChat({
  chatId,
  initialMessages,
  pausedNotice,
  context,
  onClearContext,
  autoFocus = false,
}: AssistantChatProps) {
  const transport = useMemo(
    () =>
      new DefaultChatTransport<UIMessage>({
        api: ASSISTANT_CHAT_URL,
        // Bun's `typeof fetch` adds `preconnect`, which the transport never calls.
        fetch: assistantFetch as typeof fetch,
      }),
    [],
  );
  const { messages, sendMessage, status, stop, error, clearError, regenerate } = useChat({
    id: chatId,
    messages: initialMessages,
    transport,
    resume: true,
  });
  const [input, setInput] = useState("");
  const busy = status === "submitted" || status === "streaming";
  const paused = pausedNotice !== null;
  const contextRef = useRef(context);
  contextRef.current = context;

  const send = useCallback(
    (text: string) => {
      const chip = contextRef.current;
      void sendMessage({ text, ...(chip ? { metadata: contextMetadata(chip) } : {}) });
      if (chip) onClearContext();
    },
    [sendMessage, onClearContext],
  );
  const store = useProposalFollowUps(messages, send, status === "ready" && !paused);

  const onStop = () => {
    void stopChatTurn(chatId).then(() => stop());
  };

  const formRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (autoFocus) formRef.current?.querySelector("textarea")?.focus();
  }, [autoFocus]);

  const streamingId = busy ? messages.at(-1)?.id : undefined;
  return (
    <ProposalStoreContext.Provider value={store}>
      <Conversation contentKey={contentSize(messages)}>
        {messages.length === 0 ? (
          <ConversationEmptyState>
            <Sparkles className="size-5 text-primary" aria-hidden="true" />
            <p className="text-sm font-semibold text-foreground">Ask about your workspace</p>
            <p className="max-w-[32ch] text-xs text-muted-foreground">
              The assistant reads your configuration and runs, and proposes changes for you to
              apply.
            </p>
            <Suggestions className="mt-3">
              {STARTER_PROMPTS.map((prompt) => (
                <Suggestion key={prompt} suggestion={prompt} disabled={paused} onPick={send} />
              ))}
            </Suggestions>
          </ConversationEmptyState>
        ) : (
          messages.map((message) => (
            <AssistantMessage
              key={message.id}
              message={message}
              streaming={message.id === streamingId}
            />
          ))
        )}
        {status === "submitted" ? (
          <p className="text-xs text-subtle-foreground" aria-live="polite">
            Waiting for the assistant…
          </p>
        ) : null}
        {error ? (
          <div
            role="alert"
            className="space-y-2 rounded-md border border-danger-border bg-danger-subtle p-3 text-xs text-danger"
          >
            <p>Something went wrong: {error.message || "the reply failed."}</p>
            <div className="flex gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={paused}
                title={pausedNotice ?? undefined}
                onClick={() => void regenerate()}
              >
                Retry
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={clearError}>
                Dismiss
              </Button>
            </div>
          </div>
        ) : null}
      </Conversation>
      <div ref={formRef} className="border-t border-border p-3">
        <PromptInput
          value={input}
          onChange={setInput}
          onSubmit={(text) => {
            send(text);
            setInput("");
          }}
          onStop={onStop}
          busy={busy}
          disabled={paused}
          disabledNotice={pausedNotice}
          header={
            context ? <ContextChip label={contextLabel(context)} onRemove={onClearContext} /> : null
          }
        />
      </div>
    </ProposalStoreContext.Provider>
  );
}
