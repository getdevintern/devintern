/**
 * Parser for `codex exec --json` JSONL events (Codex CLI 0.173 schema).
 *
 * Line shapes used:
 * - `{"type":"thread.started","thread_id":…}` → `session` (the id `codex exec
 *   resume <id>` accepts)
 * - `{"type":"item.started"|"item.updated"|"item.completed","item":{…}}`:
 *   - `agent_message` / `reasoning` carry the full text so far; the parser
 *     emits only the new suffix as a delta and closes the part on completion
 *   - `mcp_tool_call`, `command_execution`, `file_change`, `web_search` →
 *     `tool-call` (on start) and `tool-result` (on completion)
 * - `{"type":"turn.completed","usage":{…}}` → `usage`, then `done`
 * - `{"type":"turn.failed","error":{"message"}}` → `error`
 * - `{"type":"error","message"}` is not final on its own: Codex also sends
 *   it for notices it recovers from (stream reconnects), and a real failure
 *   is followed by `turn.failed`. The parser logs it and keeps the last one,
 *   emitting it as `error` only if the output ends without `turn.completed`
 *   or `turn.failed`.
 *
 * Other events (`turn.started`, `todo_list` items, …) are ignored.
 */

import { asNumber, asObject, asString } from "../json-fields.js";
import type { AgentStreamLineParser, AgentStreamParserSink, AgentStreamUsage } from "../types.js";

type CodexToolItem = {
  kind: "tool";
  id: string;
  toolName: string;
  input: unknown;
  output: unknown;
  isError: boolean;
};

type CodexTextItem = { kind: "agent_message" | "reasoning"; id: string; text: string };

type CodexItem = CodexTextItem | CodexToolItem | { kind: "other"; id: string; type: string };

type CodexItemPhase = "started" | "updated" | "completed";

type CodexLine =
  | { kind: "thread-started"; threadId: string }
  | { kind: "item"; phase: CodexItemPhase; item: CodexItem }
  | { kind: "turn-completed"; usage?: AgentStreamUsage }
  | { kind: "failed"; message: string }
  | { kind: "error-notice"; message: string }
  | { kind: "ignored"; description: string };

/** Statuses Codex reports for a tool item that did not succeed. */
const FAILED_STATUSES = new Set(["failed", "declined"]);

function parseToolItem(item: Record<string, unknown>, id: string, type: string): CodexItem {
  const status = asString(item.status) ?? "";
  const failed = FAILED_STATUSES.has(status);
  switch (type) {
    case "mcp_tool_call": {
      const error = asString(asObject(item.error)?.message);
      return {
        kind: "tool",
        id,
        toolName: `mcp__${asString(item.server) ?? "unknown"}__${asString(item.tool) ?? "unknown"}`,
        input: item.arguments ?? {},
        output: error ?? item.result ?? null,
        isError: failed || error !== undefined,
      };
    }
    case "command_execution": {
      const exitCode = asNumber(item.exit_code);
      return {
        kind: "tool",
        id,
        toolName: "shell",
        input: { command: asString(item.command) ?? "" },
        output: { output: asString(item.aggregated_output) ?? "", exitCode },
        isError: failed || (exitCode !== undefined && exitCode !== 0),
      };
    }
    case "file_change":
      return {
        kind: "tool",
        id,
        toolName: "file_change",
        input: { changes: item.changes ?? [] },
        output: { status },
        isError: failed,
      };
    default:
      // web_search (the only remaining TOOL_ITEM_TYPES entry)
      return {
        kind: "tool",
        id,
        toolName: "web_search",
        input: { query: asString(item.query) ?? "" },
        output: { query: asString(item.query) ?? "" },
        isError: failed,
      };
  }
}

const TOOL_ITEM_TYPES = new Set([
  "mcp_tool_call",
  "command_execution",
  "file_change",
  "web_search",
]);

function parseItem(value: unknown): CodexItem {
  const item = asObject(value) ?? {};
  const id = asString(item.id) ?? "item";
  const type = asString(item.type) ?? "unknown";
  if (type === "agent_message" || type === "reasoning") {
    return { kind: type, id, text: asString(item.text) ?? "" };
  }
  if (TOOL_ITEM_TYPES.has(type)) {
    return parseToolItem(item, id, type);
  }
  return { kind: "other", id, type };
}

/** Token counts of a Codex usage object; undefined when it is not an object. */
export function parseCodexUsage(value: unknown): AgentStreamUsage | undefined {
  const usage = asObject(value);
  if (!usage) {
    return undefined;
  }
  return {
    inputTokens: asNumber(usage.input_tokens),
    outputTokens: asNumber(usage.output_tokens),
    cachedInputTokens: asNumber(usage.cached_input_tokens),
    // Absent in older versions. Codex itself writes 0 when the API sends no count.
    cacheWriteTokens: asNumber(usage.cache_write_input_tokens),
    reasoningTokens: asNumber(usage.reasoning_output_tokens),
  };
}

/** Parse one JSONL line into a named Codex line type. */
function parseCodexLine(value: unknown): CodexLine {
  const line = asObject(value);
  const type = asString(line?.type) ?? "unknown";
  switch (type) {
    case "thread.started": {
      const threadId = asString(line?.thread_id);
      return threadId
        ? { kind: "thread-started", threadId }
        : { kind: "ignored", description: type };
    }
    case "item.started":
    case "item.updated":
    case "item.completed":
      return {
        kind: "item",
        phase: type.slice("item.".length) as CodexItemPhase,
        item: parseItem(line?.item),
      };
    case "turn.completed":
      return { kind: "turn-completed", usage: parseCodexUsage(line?.usage) };
    case "turn.failed":
      return {
        kind: "failed",
        message: asString(asObject(line?.error)?.message) ?? "Codex turn failed",
      };
    case "error":
      return {
        kind: "error-notice",
        message: asString(line?.message) ?? "Codex reported an error",
      };
    default:
      return { kind: "ignored", description: type };
  }
}

/** Stateful mapper from Codex lines to normalized events for one run. */
class CodexStreamParser implements AgentStreamLineParser {
  /** Text already emitted per message/reasoning item. */
  private readonly emittedText = new Map<string, string>();
  private readonly toolCalls = new Set<string>();
  private lastMessage: string | undefined;
  /** Last top-level `error` line, reported only if the turn never ends. */
  private pendingError: string | undefined;

  constructor(private readonly sink: AgentStreamParserSink) {}

  line(value: unknown): void {
    const line = parseCodexLine(value);
    switch (line.kind) {
      case "thread-started":
        this.sink.emit({ type: "session", sessionId: line.threadId });
        return;
      case "item":
        this.onItem(line.phase, line.item);
        return;
      case "turn-completed":
        if (line.usage) {
          this.sink.emit({ type: "usage", ...line.usage });
        }
        this.sink.emit({ type: "done", result: this.lastMessage });
        return;
      case "failed":
        this.sink.emit({ type: "error", message: line.message });
        return;
      case "error-notice":
        this.pendingError = line.message;
        this.sink.log(`error notice: ${line.message}`);
        return;
      case "ignored":
        this.sink.log(`ignored event: ${line.description}`);
    }
  }

  end(): void {
    // Dropped by the sink when turn.completed / turn.failed already ended the run.
    if (this.pendingError !== undefined) {
      this.sink.emit({ type: "error", message: this.pendingError });
    }
  }

  private onItem(phase: CodexItemPhase, item: CodexItem): void {
    switch (item.kind) {
      case "tool":
        this.onTool(phase, item);
        return;
      case "other":
        this.sink.log(`ignored item: ${item.type}`);
        return;
      default:
        this.onText(phase, item);
    }
  }

  private onText(phase: CodexItemPhase, item: CodexTextItem): void {
    const { id, text } = item;
    const isText = item.kind === "agent_message";
    const emitted = this.emittedText.get(id) ?? "";
    if (text.startsWith(emitted) && text.length > emitted.length) {
      this.emittedText.set(id, text);
      this.sink.emit({
        type: isText ? "text-delta" : "reasoning-delta",
        id,
        delta: text.slice(emitted.length),
      });
    } else if (!text.startsWith(emitted)) {
      this.sink.log(`item ${id} text was rewritten; keeping the streamed version`);
    }
    if (phase !== "completed") {
      return;
    }
    if (isText) {
      this.lastMessage = text;
    }
    if (this.emittedText.delete(id)) {
      this.sink.emit({ type: isText ? "text-end" : "reasoning-end", id });
    }
  }

  private onTool(phase: CodexItemPhase, item: CodexToolItem): void {
    if (!this.toolCalls.has(item.id)) {
      this.toolCalls.add(item.id);
      this.sink.emit({
        type: "tool-call",
        toolCallId: item.id,
        toolName: item.toolName,
        input: item.input,
      });
    }
    if (phase === "completed") {
      this.sink.emit({
        type: "tool-result",
        toolCallId: item.id,
        output: item.output,
        isError: item.isError,
      });
    }
  }
}

/** Create a stream parser for one Codex run. */
export function createCodexStreamParser(sink: AgentStreamParserSink): AgentStreamLineParser {
  return new CodexStreamParser(sink);
}
