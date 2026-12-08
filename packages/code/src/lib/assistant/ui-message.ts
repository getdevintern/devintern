/**
 * Domain types for the AI SDK UI message protocol the dashboard assistant
 * speaks (`UIMessage` and the UI message stream chunks), plus parsing of the
 * `POST /api/assistant/chat` body.
 *
 * The server writes the stream by hand instead of depending on `ai`, so only
 * the subset of the protocol the assistant emits is modelled here.
 */

import type { InjectedAttachment } from "../workspace/attachment-files";
import { parseMessageFiles } from "./message-files";
import { parseWireContext } from "./subject";
import type { WireContext } from "./subject";

/** One part of a stored or streamed {@link UIMessage}, in AI SDK shape. */
export type UIMessagePart =
  | { type: "text"; text: string; state?: "streaming" | "done" }
  | { type: "reasoning"; text: string; state?: "streaming" | "done" }
  | { type: "step-start" }
  | ToolUIPart
  | { type: "file"; mediaType: string; url: string; filename?: string };

/** Lifecycle of a tool part. */
export type ToolPartState = "input-available" | "output-available" | "output-error";

/**
 * An agent tool call: a `dynamic-tool` part for ordinary tools, or a typed
 * `tool-<name>` part for tools the UI renders itself (the proposal cards).
 */
export interface ToolUIPart {
  type: "dynamic-tool" | `tool-${string}`;
  /** Set on `dynamic-tool` parts only. */
  toolName?: string;
  toolCallId: string;
  state: ToolPartState;
  input: unknown;
  output?: unknown;
  errorText?: string;
  providerExecuted?: boolean;
}

/** A chat message in AI SDK `UIMessage` shape. */
export interface UIMessage {
  id: string;
  role: "user" | "assistant" | "system";
  parts: UIMessagePart[];
}

/** Chunks of the AI SDK UI message stream (`x-vercel-ai-ui-message-stream: v1`). */
export type UIMessageChunk =
  | { type: "start"; messageId: string }
  | { type: "finish" }
  | { type: "abort" }
  | { type: "start-step" }
  | { type: "finish-step" }
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "reasoning-start"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string }
  | {
      type: "tool-input-available";
      toolCallId: string;
      toolName: string;
      input: unknown;
      dynamic?: boolean;
      providerExecuted: true;
    }
  | {
      type: "tool-output-available";
      toolCallId: string;
      output: unknown;
      dynamic?: boolean;
      providerExecuted: true;
    }
  | {
      type: "tool-output-error";
      toolCallId: string;
      errorText: string;
      dynamic?: boolean;
      providerExecuted: true;
    }
  | { type: "error"; errorText: string };

/** Parsed `POST /api/assistant/chat` body. */
export interface ChatRequest {
  chatId: string;
  /** The last user message, the only one the server takes from the client. */
  message: UIMessage;
  /** Bytes of the message's new file parts, still to be written to disk. */
  uploads?: InjectedAttachment[];
  /** Page context the UI sends with the first turn (free text, capped). */
  pageContext?: string;
  /**
   * The page the message was sent from (`metadata.context`), not yet
   * validated. On a chat's first message it decides the chat's kind and subject.
   */
  context?: WireContext;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Chat and message ids become directory names and SQL keys. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_TEXT_CHARS = 100_000;
const MAX_CONTEXT_CHARS = 8_000;

/** Whether `value` is a usable chat or message id. */
export function isAssistantId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A user-authored text part (file parts are parsed together, see `parseMessageFiles`). */
function parseTextPart(value: unknown): UIMessagePart | null {
  if (!isRecord(value)) return null;
  if (value.type === "text" && typeof value.text === "string") {
    return { type: "text", text: value.text.slice(0, MAX_TEXT_CHARS) };
  }
  return null;
}

function parsePageContext(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, MAX_CONTEXT_CHARS) : undefined;
}

/**
 * Parse the `DefaultChatTransport` body `{ id, messages, context? }`. Only
 * the last message is used, and it must be a user message with text.
 */
export function parseChatRequest(body: unknown): Parsed<ChatRequest> {
  if (!isRecord(body)) return { ok: false, error: "expected a JSON object with id and messages" };
  if (!isAssistantId(body.id)) {
    return { ok: false, error: "id must be 1-100 letters, digits, '_' or '-'" };
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { ok: false, error: "messages must be a non-empty array" };
  }
  const last: unknown = body.messages.at(-1);
  if (!isRecord(last) || last.role !== "user") {
    return { ok: false, error: "the last message must be a user message" };
  }
  if (!isAssistantId(last.id)) {
    return { ok: false, error: "message id must be 1-100 letters, digits, '_' or '-'" };
  }
  const rawParts: unknown[] = Array.isArray(last.parts) ? last.parts : [];
  const files = parseMessageFiles(last.id, rawParts);
  if (!files.ok) return files;
  const parts = [
    ...rawParts.map(parseTextPart).filter((part): part is UIMessagePart => part !== null),
    ...files.value.parts,
  ];
  const message: UIMessage = { id: last.id, role: "user", parts };
  if (!messageText(message).trim()) {
    return { ok: false, error: "the last user message has no text" };
  }
  const context = parseContextField(body, last);
  if (!context.ok) return context;
  const metadata = isRecord(last.metadata) ? last.metadata : {};
  const pageContext = parsePageContext(body.context ?? metadata.contextPrefix);
  return {
    ok: true,
    value: {
      chatId: body.id,
      message,
      ...(files.value.uploads.length > 0 ? { uploads: files.value.uploads } : {}),
      ...(pageContext ? { pageContext } : {}),
      ...(context.value ? { context: context.value } : {}),
    },
  };
}

/**
 * The structured page context: the last message's `metadata.context` (what
 * the drawer sends), else an object `context` in the body.
 */
function parseContextField(
  body: Record<string, unknown>,
  last: Record<string, unknown>,
): Parsed<WireContext | undefined> {
  const metadata = isRecord(last.metadata) ? last.metadata : {};
  const raw =
    metadata.context !== undefined && metadata.context !== null
      ? metadata.context
      : isRecord(body.context)
        ? body.context
        : undefined;
  if (raw === undefined) return { ok: true, value: undefined };
  const parsed = parseWireContext(raw);
  return parsed.ok ? parsed : { ok: false, error: `invalid page context: ${parsed.error}` };
}

/** Concatenated text parts of a message. */
export function messageText(message: UIMessage): string {
  return message.parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/**
 * Parse a stored `parts` JSON column. Parts the server wrote itself are
 * trusted in shape; anything that is not an object with a string `type` is
 * dropped so a hand-edited row cannot break the chat view.
 */
export function parseStoredParts(raw: string): UIMessagePart[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value.filter(
    (part): part is UIMessagePart => isRecord(part) && typeof part.type === "string",
  );
}
