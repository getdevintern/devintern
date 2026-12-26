/**
 * Parser for Claude Code `--output-format stream-json --verbose
 * --include-partial-messages` output (verified against Claude Code 2.1.334).
 *
 * Line shapes used:
 * - `{"type":"system","subtype":"init","session_id":…}` → `session`
 * - `{"type":"stream_event","event":{…},"api_message_id":…}` wraps Messages
 *   API stream events: `content_block_start/delta/stop` with `text_delta` /
 *   `thinking_delta` give text and reasoning deltas.
 * - `{"type":"assistant","message":{"id",content:[…]}}` carries complete
 *   blocks: `tool_use` → `tool-call`. Text and thinking are taken from here
 *   only when the message was not streamed (no partial messages).
 * - `{"type":"user","message":{content:[{"type":"tool_result",…}]}}` → `tool-result`
 * - `{"type":"result","subtype","is_error","result","usage"}` → `usage`, then
 *   `done` or `error`.
 *
 * Other lines (hooks, status, rate-limit notices, signature deltas) are ignored.
 */

import { asArray, asNumber, asObject, asString } from "../json-fields.js";
import type { AgentStreamLineParser, AgentStreamParserSink, AgentStreamUsage } from "../types.js";

type ClaudeContentBlock =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool_use"; id: string; name: string; input: unknown }
  | { kind: "tool_result"; toolUseId: string; content: unknown; isError: boolean }
  | { kind: "other"; type: string };

type ClaudeStreamLine =
  | { kind: "init"; sessionId: string }
  | { kind: "message-start"; messageId: string }
  | { kind: "block-delta"; messageId?: string; index: number; deltaType: string; text: string }
  | { kind: "block-stop"; messageId?: string; index: number }
  | { kind: "assistant"; messageId?: string; blocks: ClaudeContentBlock[] }
  | { kind: "user"; blocks: ClaudeContentBlock[] }
  | {
      kind: "result";
      isError: boolean;
      subtype: string;
      result?: string;
      errors: string[];
      usage?: AgentStreamUsage;
    }
  | { kind: "ignored"; description: string };

/** Per-type parsers for message content blocks; other types map to `other`. */
const CONTENT_BLOCK_PARSERS: Record<
  string,
  (block: Record<string, unknown>) => ClaudeContentBlock
> = {
  text: (block) => ({ kind: "text", text: asString(block.text) ?? "" }),
  thinking: (block) => ({ kind: "thinking", text: asString(block.thinking) ?? "" }),
  tool_use: (block) => ({
    kind: "tool_use",
    id: asString(block.id) ?? "",
    name: asString(block.name) ?? "",
    input: block.input ?? {},
  }),
  tool_result: (block) => ({
    kind: "tool_result",
    toolUseId: asString(block.tool_use_id) ?? "",
    content: block.content ?? null,
    isError: block.is_error === true,
  }),
};

function parseContentBlock(value: unknown): ClaudeContentBlock {
  const block = asObject(value) ?? {};
  const type = asString(block.type) ?? "unknown";
  return CONTENT_BLOCK_PARSERS[type]?.(block) ?? { kind: "other", type };
}

function parseBlocks(message: Record<string, unknown> | undefined): ClaudeContentBlock[] {
  return asArray(message?.content).map(parseContentBlock);
}

/** Token counts of a Claude usage object; undefined when it is not an object. */
export function parseClaudeUsage(value: unknown): AgentStreamUsage | undefined {
  const usage = asObject(value);
  if (!usage) {
    return undefined;
  }
  return {
    inputTokens: asNumber(usage.input_tokens),
    outputTokens: asNumber(usage.output_tokens),
    cachedInputTokens: asNumber(usage.cache_read_input_tokens),
    cacheWriteTokens: asNumber(usage.cache_creation_input_tokens),
    reasoningTokens: asNumber(asObject(usage.output_tokens_details)?.thinking_tokens),
  };
}

function parseBlockDelta(
  event: Record<string, unknown>,
  messageId: string | undefined,
  index: number,
): ClaudeStreamLine {
  const delta = asObject(event.delta) ?? {};
  return {
    kind: "block-delta",
    messageId,
    index,
    deltaType: asString(delta.type) ?? "unknown",
    text: asString(delta.text) ?? asString(delta.thinking) ?? "",
  };
}

function parseStreamEvent(line: Record<string, unknown>): ClaudeStreamLine {
  const event = asObject(line.event) ?? {};
  const type = asString(event.type) ?? "unknown";
  const messageId = asString(line.api_message_id);
  const index = asNumber(event.index) ?? 0;
  switch (type) {
    case "message_start": {
      const id = asString(asObject(event.message)?.id);
      return id ? { kind: "message-start", messageId: id } : { kind: "ignored", description: type };
    }
    case "content_block_delta":
      return parseBlockDelta(event, messageId, index);
    case "content_block_stop":
      return { kind: "block-stop", messageId, index };
    default:
      // content_block_start: parts open lazily on their first non-empty delta.
      return { kind: "ignored", description: `stream_event ${type}` };
  }
}

function parseResult(line: Record<string, unknown>): ClaudeStreamLine {
  const errors = asArray(line.errors)
    .map((entry) => asString(entry) ?? asString(asObject(entry)?.message))
    .filter((entry): entry is string => Boolean(entry));
  return {
    kind: "result",
    isError: line.is_error === true,
    subtype: asString(line.subtype) ?? "unknown",
    result: asString(line.result),
    errors,
    usage: parseClaudeUsage(line.usage),
  };
}

/** Parse one stream-json line into a named Claude line type. */
function parseClaudeLine(value: unknown): ClaudeStreamLine {
  const line = asObject(value);
  const type = asString(line?.type) ?? "unknown";
  if (!line) {
    return { kind: "ignored", description: "non-object JSON" };
  }
  switch (type) {
    case "system": {
      const sessionId = asString(line.session_id);
      return line.subtype === "init" && sessionId
        ? { kind: "init", sessionId }
        : { kind: "ignored", description: `system ${asString(line.subtype) ?? ""}` };
    }
    case "stream_event":
      return parseStreamEvent(line);
    case "assistant": {
      const message = asObject(line.message);
      return { kind: "assistant", messageId: asString(message?.id), blocks: parseBlocks(message) };
    }
    case "user":
      return { kind: "user", blocks: parseBlocks(asObject(line.message)) };
    case "result":
      return parseResult(line);
    default:
      return { kind: "ignored", description: type };
  }
}

type PartKind = "text" | "reasoning";

/** Stateful mapper from Claude lines to normalized events for one run. */
class ClaudeStreamParser implements AgentStreamLineParser {
  private currentMessageId = "msg";
  private readonly streamedMessages = new Set<string>();
  /** Streamed blocks that emitted at least one delta, keyed by part id. */
  private readonly openParts = new Map<string, PartKind>();
  private readonly toolCalls = new Set<string>();
  private sessionId: string | undefined;
  private fallbackSeq = 0;

  constructor(private readonly sink: AgentStreamParserSink) {}

  line(value: unknown): void {
    const line = parseClaudeLine(value);
    switch (line.kind) {
      case "init":
        if (line.sessionId !== this.sessionId) {
          this.sessionId = line.sessionId;
          this.sink.emit({ type: "session", sessionId: line.sessionId });
        }
        return;
      case "message-start":
        this.currentMessageId = line.messageId;
        this.streamedMessages.add(line.messageId);
        return;
      case "block-stop":
        this.closePart(this.partId(line.messageId, line.index));
        return;
      case "block-delta":
        this.onDelta(line);
        return;
      case "assistant":
        this.onAssistant(line.messageId, line.blocks);
        return;
      case "user":
        this.onToolResults(line.blocks);
        return;
      case "result":
        this.onResult(line);
        return;
      case "ignored":
        this.sink.log(`ignored event: ${line.description}`);
    }
  }

  private partId(messageId: string | undefined, index: number): string {
    return `${messageId ?? this.currentMessageId}:${index}`;
  }

  private onDelta(line: Extract<ClaudeStreamLine, { kind: "block-delta" }>): void {
    const kind: PartKind | undefined =
      line.deltaType === "text_delta"
        ? "text"
        : line.deltaType === "thinking_delta"
          ? "reasoning"
          : undefined;
    if (!kind || !line.text) {
      return;
    }
    const id = this.partId(line.messageId, line.index);
    this.openParts.set(id, kind);
    this.sink.emit({
      type: kind === "text" ? "text-delta" : "reasoning-delta",
      id,
      delta: line.text,
    });
  }

  private closePart(id: string): void {
    const kind = this.openParts.get(id);
    if (kind) {
      this.openParts.delete(id);
      this.sink.emit({ type: kind === "text" ? "text-end" : "reasoning-end", id });
    }
  }

  private onAssistant(messageId: string | undefined, blocks: ClaudeContentBlock[]): void {
    const streamed = messageId !== undefined && this.streamedMessages.has(messageId);
    for (const block of blocks) {
      if (block.kind === "tool_use" && block.id && !this.toolCalls.has(block.id)) {
        this.toolCalls.add(block.id);
        this.sink.emit({
          type: "tool-call",
          toolCallId: block.id,
          toolName: block.name,
          input: block.input,
        });
      } else if ((block.kind === "text" || block.kind === "thinking") && !streamed && block.text) {
        // No partial messages for this message: emit the whole block at once.
        const id = `${messageId ?? "msg"}:full${this.fallbackSeq++}`;
        const text = block.kind === "text";
        this.sink.emit({ type: text ? "text-delta" : "reasoning-delta", id, delta: block.text });
        this.sink.emit({ type: text ? "text-end" : "reasoning-end", id });
      }
    }
  }

  private onToolResults(blocks: ClaudeContentBlock[]): void {
    for (const block of blocks) {
      if (block.kind === "tool_result") {
        this.sink.emit({
          type: "tool-result",
          toolCallId: block.toolUseId,
          output: block.content,
          isError: block.isError,
        });
      }
    }
  }

  private onResult(line: Extract<ClaudeStreamLine, { kind: "result" }>): void {
    // Deleting the current entry while iterating a Map is safe.
    for (const id of this.openParts.keys()) {
      this.closePart(id);
    }
    if (line.usage) {
      this.sink.emit({ type: "usage", ...line.usage });
    }
    if (line.isError || line.subtype !== "success") {
      const message =
        line.errors.join("; ") || line.result || `Claude Code run ended with ${line.subtype}`;
      this.sink.emit({ type: "error", message });
      return;
    }
    this.sink.emit({ type: "done", result: line.result });
  }
}

/** Create a stream parser for one Claude Code run. */
export function createClaudeStreamParser(sink: AgentStreamParserSink): AgentStreamLineParser {
  return new ClaudeStreamParser(sink);
}
