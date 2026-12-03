/**
 * `AgentStreamEvent` → AI SDK UI message stream adapter, the SSE encoding of
 * its chunks, and the builder that folds emitted chunks back into the
 * assistant `UIMessage` saved when a turn ends.
 */

import type { AgentStreamEvent } from "@devintern/agent-harness";

import type { ToolUIPart, UIMessage, UIMessageChunk, UIMessagePart } from "./ui-message";

/** Header that tells the AI SDK client the body is a UI message stream. */
export const UI_MESSAGE_STREAM_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "x-vercel-ai-ui-message-stream": "v1",
  "x-accel-buffering": "no",
};

/** SSE frame for one chunk. */
export function encodeChunk(chunk: UIMessageChunk): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/** The SSE frame that ends every UI message stream. */
export const DONE_FRAME = "data: [DONE]\n\n";

/** How a harness tool call is presented to the UI. */
export interface MappedToolCall {
  /** Tool name sent to the UI; a typed part becomes `tool-<toolName>`. */
  toolName: string;
  input: unknown;
  /** `true` renders a generic `dynamic-tool` part; `false` a typed `tool-<toolName>` part. */
  dynamic: boolean;
}

/**
 * Mapping hook for agent tool calls. The default keeps every call a dynamic
 * tool. TODO(local-assistant-mcp-proposals): map
 * `mcp__devintern__propose_*` calls to the typed `tool-propose*` parts here.
 */
export type ToolCallMapper = (call: {
  toolCallId: string;
  toolName: string;
  input: unknown;
}) => MappedToolCall;

/** Default {@link ToolCallMapper}: every agent tool call is a `dynamic-tool` part. */
export const dynamicToolCall: ToolCallMapper = ({ toolName, input }) => ({
  toolName,
  input,
  dynamic: true,
});

/**
 * Stateful adapter for one assistant reply. Opens text and reasoning parts
 * on their first delta, remembers how each tool call was mapped so its
 * result uses the same part, and closes whatever is open when the reply ends.
 */
export class AgentEventAdapter {
  private readonly openText = new Set<string>();
  private readonly openReasoning = new Set<string>();
  private readonly tools = new Map<string, boolean>();
  private sessionId: string | undefined;

  constructor(private readonly mapToolCall: ToolCallMapper = dynamicToolCall) {}

  /** Session id reported by the harness, once seen. */
  get session(): string | undefined {
    return this.sessionId;
  }

  /** Drop the session seen so far (it could not be resumed). */
  forgetSession(): void {
    this.sessionId = undefined;
  }

  /** Opening chunks of a reply. */
  start(messageId: string): UIMessageChunk[] {
    return [{ type: "start", messageId }, { type: "start-step" }];
  }

  /**
   * Chunks for one agent event. `done` and `error` close open parts but do
   * not end the reply: the caller decides with {@link finish} or {@link abort}.
   */
  map(event: AgentStreamEvent): UIMessageChunk[] {
    switch (event.type) {
      case "session":
        this.sessionId = event.sessionId;
        return [];
      case "text-delta":
        return this.delta(this.openText, "text", event.id, event.delta);
      case "text-end":
        return this.end(this.openText, "text", event.id);
      case "reasoning-delta":
        return this.delta(this.openReasoning, "reasoning", event.id, event.delta);
      case "reasoning-end":
        return this.end(this.openReasoning, "reasoning", event.id);
      case "tool-call":
        return this.toolCall(event.toolCallId, event.toolName, event.input);
      case "tool-result":
        return this.toolResult(event.toolCallId, event.output, event.isError);
      case "error":
        return [...this.closeOpenParts(), { type: "error", errorText: event.message }];
      case "usage":
      case "done":
        return [];
    }
  }

  /** Close open parts and end the reply normally. */
  finish(): UIMessageChunk[] {
    return [...this.closeOpenParts(), { type: "finish-step" }, { type: "finish" }];
  }

  /** End the reply with an error (a rejected run, a refused turn). */
  fail(errorText: string): UIMessageChunk[] {
    return [
      ...this.closeOpenParts(),
      { type: "error", errorText },
      { type: "finish-step" },
      { type: "finish" },
    ];
  }

  /** End a reply the user stopped. */
  abort(): UIMessageChunk[] {
    return [...this.closeOpenParts(), { type: "finish-step" }, { type: "abort" }];
  }

  private delta(
    open: Set<string>,
    kind: "text" | "reasoning",
    id: string,
    delta: string,
  ): UIMessageChunk[] {
    const chunks: UIMessageChunk[] = [];
    if (!open.has(id)) {
      open.add(id);
      chunks.push({ type: `${kind}-start`, id });
    }
    chunks.push({ type: `${kind}-delta`, id, delta });
    return chunks;
  }

  private end(open: Set<string>, kind: "text" | "reasoning", id: string): UIMessageChunk[] {
    if (!open.delete(id)) return [];
    return [{ type: `${kind}-end`, id }];
  }

  private toolCall(toolCallId: string, toolName: string, input: unknown): UIMessageChunk[] {
    const mapped = this.mapToolCall({ toolCallId, toolName, input });
    this.tools.set(toolCallId, mapped.dynamic);
    return [
      {
        type: "tool-input-available",
        toolCallId,
        toolName: mapped.toolName,
        input: mapped.input,
        ...(mapped.dynamic ? { dynamic: true } : {}),
        providerExecuted: true,
      },
    ];
  }

  private toolResult(toolCallId: string, output: unknown, isError: boolean): UIMessageChunk[] {
    const dynamic = this.tools.get(toolCallId);
    // A result for a call never announced has no part to attach to.
    if (dynamic === undefined) return [];
    const flag = dynamic ? { dynamic: true } : {};
    if (isError) {
      const errorText = typeof output === "string" ? output : JSON.stringify(output);
      return [
        { type: "tool-output-error", toolCallId, errorText, ...flag, providerExecuted: true },
      ];
    }
    return [{ type: "tool-output-available", toolCallId, output, ...flag, providerExecuted: true }];
  }

  private closeOpenParts(): UIMessageChunk[] {
    const chunks: UIMessageChunk[] = [];
    for (const id of this.openText) chunks.push({ type: "text-end", id });
    for (const id of this.openReasoning) chunks.push({ type: "reasoning-end", id });
    this.openText.clear();
    this.openReasoning.clear();
    return chunks;
  }
}

/**
 * Folds emitted chunks into the assistant {@link UIMessage}, the same way the
 * AI SDK client does, so a stopped or failed reply is saved with exactly the
 * output the user saw.
 */
export class UIMessageBuilder {
  private readonly parts: UIMessagePart[] = [];
  private readonly textParts = new Map<string, { type: "text" | "reasoning"; text: string }>();
  private readonly toolParts = new Map<string, ToolUIPart>();
  private errorText: string | undefined;

  constructor(private readonly messageId: string) {}

  /** Apply one emitted chunk. */
  add(chunk: UIMessageChunk): void {
    switch (chunk.type) {
      case "start-step":
        this.parts.push({ type: "step-start" });
        return;
      case "text-start":
      case "reasoning-start":
        this.openTextPart(chunk.type === "text-start" ? "text" : "reasoning", chunk.id);
        return;
      case "text-delta":
      case "reasoning-delta": {
        const part = this.textParts.get(chunk.id);
        if (part) part.text += chunk.delta;
        return;
      }
      case "text-end":
      case "reasoning-end": {
        const part = this.textParts.get(chunk.id);
        if (part) (part as { state?: string }).state = "done";
        this.textParts.delete(chunk.id);
        return;
      }
      case "tool-input-available":
        this.openToolPart(chunk);
        return;
      case "tool-output-available":
      case "tool-output-error":
        this.settleToolPart(chunk);
        return;
      case "error":
        this.errorText = chunk.errorText;
        return;
      default:
        return;
    }
  }

  /** Error the reply ended with, if any. */
  get error(): string | undefined {
    return this.errorText;
  }

  /** Whether the reply produced any visible output. */
  get hasContent(): boolean {
    return this.parts.some((part) => part.type !== "step-start");
  }

  /** The assistant message so far. */
  message(): UIMessage {
    return { id: this.messageId, role: "assistant", parts: structuredClone(this.parts) };
  }

  private openTextPart(type: "text" | "reasoning", id: string): void {
    const part = { type, text: "", state: "streaming" as const };
    this.parts.push(part);
    this.textParts.set(id, part);
  }

  private openToolPart(chunk: Extract<UIMessageChunk, { type: "tool-input-available" }>): void {
    const part: ToolUIPart = chunk.dynamic
      ? {
          type: "dynamic-tool",
          toolName: chunk.toolName,
          toolCallId: chunk.toolCallId,
          state: "input-available",
          input: chunk.input,
          providerExecuted: true,
        }
      : {
          type: `tool-${chunk.toolName}`,
          toolCallId: chunk.toolCallId,
          state: "input-available",
          input: chunk.input,
          providerExecuted: true,
        };
    this.parts.push(part);
    this.toolParts.set(chunk.toolCallId, part);
  }

  private settleToolPart(
    chunk: Extract<UIMessageChunk, { type: "tool-output-available" | "tool-output-error" }>,
  ): void {
    const part = this.toolParts.get(chunk.toolCallId);
    if (!part) return;
    if (chunk.type === "tool-output-error") {
      part.state = "output-error";
      part.errorText = chunk.errorText;
    } else {
      part.state = "output-available";
      part.output = chunk.output;
    }
  }
}
