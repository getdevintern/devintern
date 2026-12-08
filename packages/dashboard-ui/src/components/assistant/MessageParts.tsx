/**
 * Renders one `UIMessage` of the assistant chat, part by part: text as
 * hardened markdown, reasoning collapsed, `dynamic-tool` calls as generic
 * tool cards, and the `tool-propose*` parts as proposal cards.
 */

import type { UIMessage } from "ai";
import { Paperclip } from "lucide-react";

import { Message, MessageContent } from "@/components/ai/message";
import { Reasoning } from "@/components/ai/reasoning";
import { Response } from "@/components/ai/response";
import { Tool } from "@/components/ai/tool";
import type { ToolState } from "@/components/ai/tool";
import { contextLabel, messageContext } from "@/lib/assistant-context";
import {
  isPlanPartType,
  isProposalPartType,
  parsePlanPart,
  parseProposalPart,
} from "@/lib/assistant-proposals";

import { ContextChip } from "./ContextChip";
import { PlanCard } from "./PlanCard";
import { ProposalCard } from "./ProposalCards";

type Part = UIMessage["parts"][number];

function PartView({ part, role, streaming }: { part: Part; role: string; streaming: boolean }) {
  if (part.type === "text") {
    if (role === "user") return <span>{part.text}</span>;
    return <Response isAnimating={streaming && part.state === "streaming"}>{part.text}</Response>;
  }
  if (part.type === "file") {
    return (
      <span className="flex items-center gap-1 text-xs text-muted-foreground">
        <Paperclip className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate font-mono">{part.filename ?? "attachment"}</span>
      </span>
    );
  }
  if (part.type === "reasoning") {
    return <Reasoning text={part.text} isStreaming={streaming && part.state === "streaming"} />;
  }
  if (part.type === "dynamic-tool") {
    return (
      <Tool
        name={part.toolName}
        state={part.state as ToolState}
        input={part.input}
        output={part.state === "output-available" ? part.output : undefined}
        errorText={part.state === "output-error" ? part.errorText : undefined}
      />
    );
  }
  if (isPlanPartType(part.type)) {
    const plan = parsePlanPart(part);
    if (plan) return <PlanCard plan={plan} />;
    return (
      <p className="text-xs text-subtle-foreground" aria-live="polite">
        Preparing a plan…
      </p>
    );
  }
  if (isProposalPartType(part.type)) {
    const proposal = parseProposalPart(part);
    if (proposal) return <ProposalCard proposal={proposal} />;
    return (
      <p className="text-xs text-subtle-foreground" aria-live="polite">
        Preparing a proposal…
      </p>
    );
  }
  return null;
}

interface AssistantMessageProps {
  message: UIMessage;
  /** This message is the reply still streaming in. */
  streaming?: boolean;
}

export function AssistantMessage({ message, streaming = false }: AssistantMessageProps) {
  const context = message.role === "user" ? messageContext(message.metadata) : null;
  return (
    <Message from={message.role} data-message-id={message.id}>
      {context ? <ContextChip label={contextLabel(context)} /> : null}
      <MessageContent>
        {message.parts.map((part, index) => (
          <PartView
            key={partKey(part, index)}
            part={part}
            role={message.role}
            streaming={streaming}
          />
        ))}
      </MessageContent>
    </Message>
  );
}

function partKey(part: Part, index: number): string {
  return "toolCallId" in part && typeof part.toolCallId === "string"
    ? part.toolCallId
    : `${part.type}-${index}`;
}
