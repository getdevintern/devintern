/**
 * Client side of the dashboard assistant's HTTP contract (`/api/assistant/*`).
 *
 * Every response is parsed into a named domain type here, where it crosses
 * into the UI. Requests go through {@link assistantFetch}, which serves the
 * scripted fake backend in demo mode (see `assistant-demo.ts`).
 *
 * The server treats apply and discard as idempotent per `proposalId`: a
 * repeated request returns the first outcome instead of acting again. It
 * also writes each outcome as the proposal tool part's output, so the drawer
 * settles cards from the chat history (see `outcomesFromMessages`), including
 * a discard, which leaves no follow-up message.
 */

import type { UIMessage } from "ai";

import { subjectQuery } from "./assistant-context";
import type { SubjectContext } from "./assistant-context";
import { isAssistantDemo } from "./demo";

export const ASSISTANT_STATUS_URL = "/api/assistant/status";
/** `useChat` posts here; resume GETs `${ASSISTANT_CHAT_URL}/:id/stream`. */
export const ASSISTANT_CHAT_URL = "/api/assistant/chat";

export function chatHistoryUrl(chatId: string): string {
  return `/api/assistant/chats/${encodeURIComponent(chatId)}`;
}

/** The chat list, or only the chats about one run, PR or automation. */
export function chatsUrl(subject?: SubjectContext): string {
  return subject
    ? `/api/assistant/chats?subject=${encodeURIComponent(subjectQuery(subject))}`
    : "/api/assistant/chats";
}

/** Every PR chat the caller may open, in one request (the PR list groups them per row). */
export const PR_CHATS_URL = "/api/assistant/chats?subjectType=pr";

export function chatStopUrl(chatId: string): string {
  return `${ASSISTANT_CHAT_URL}/${encodeURIComponent(chatId)}/stop`;
}

export function proposalUrl(proposalId: string, action: "apply" | "discard"): string {
  return `/api/assistant/proposals/${encodeURIComponent(proposalId)}/${action}`;
}

/**
 * `fetch` for every assistant request: the real one, or the scripted fake
 * backend when the assistant runs in demo mode. The fake is loaded on first
 * use so it never weighs on a normal build's bundle.
 */
export async function assistantFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  if (!isAssistantDemo()) return globalThis.fetch(input, init);
  const { demoAssistantFetch } = await import("./assistant-demo");
  return demoAssistantFetch(input, init);
}

/** How far the assistant's agent sandbox confines it. */
export type AssistantConfinement = "process" | "shell+file-rules" | "none";

/** The agent sandbox assistant turns run in. */
export interface AssistantSandbox {
  /** Provider name (`nono`, `native`, …) or `none`. */
  name: string;
  confined: AssistantConfinement;
}

const CONFINEMENTS: ReadonlySet<string> = new Set(["process", "shell+file-rules", "none"]);

/** `GET /api/assistant/status`. */
export interface AssistantStatus {
  /** The sandbox turns run in, when the server reports it. */
  sandbox?: AssistantSandbox;
  enabled: boolean;
  harness?: string;
  /** Why the assistant is disabled, when it is. */
  reason?: string;
  /** Harnesses that can run the assistant, for the disabled explanation. */
  supportedHarnesses: string[];
  /** Epoch ms when the harness's usage limit resets; set while paused. */
  limitedUntil?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** The status body, or null when it is not one. */
export function parseAssistantStatus(body: unknown): AssistantStatus | null {
  if (!isRecord(body) || typeof body.enabled !== "boolean") return null;
  const supported = Array.isArray(body.supportedHarnesses)
    ? body.supportedHarnesses.filter((name): name is string => typeof name === "string")
    : [];
  const limitedUntil =
    typeof body.limitedUntil === "number" && Number.isFinite(body.limitedUntil)
      ? body.limitedUntil
      : undefined;
  const sandbox =
    optionalString(body.sandbox) &&
    typeof body.confined === "string" &&
    CONFINEMENTS.has(body.confined)
      ? { name: body.sandbox as string, confined: body.confined as AssistantConfinement }
      : undefined;
  return {
    enabled: body.enabled,
    supportedHarnesses: supported,
    ...(sandbox ? { sandbox } : {}),
    ...(optionalString(body.harness) ? { harness: optionalString(body.harness) } : {}),
    ...(optionalString(body.reason) ? { reason: optionalString(body.reason) } : {}),
    ...(limitedUntil !== undefined ? { limitedUntil } : {}),
  };
}

/** Short drawer label for the sandbox turns run in. */
export function sandboxLabel(sandbox: AssistantSandbox): string {
  switch (sandbox.confined) {
    case "process":
      return `Sandboxed: ${sandbox.name}`;
    case "shell+file-rules":
      return `Sandboxed: ${sandbox.name} (shell + file rules)`;
    case "none":
      return "Unsandboxed";
  }
}

/** Whether the status says chat turns are refused right now. */
export function isPaused(status: AssistantStatus, now: number): boolean {
  return status.limitedUntil !== undefined && status.limitedUntil > now;
}

/** The paused notice, with the reset time in the viewer's locale. */
export function pausedMessage(limitedUntil: number): string {
  const at = new Date(limitedUntil).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return `Paused: your agent usage limit resets at ${at}`;
}

/** The status route answered 404: this dashboard does not serve the assistant. */
export class AssistantNotServedError extends Error {}

export async function fetchAssistantStatus(signal?: AbortSignal): Promise<AssistantStatus> {
  const response = await assistantFetch(ASSISTANT_STATUS_URL, { signal });
  if (!response.ok) {
    const message = `Assistant status failed (HTTP ${response.status})`;
    throw response.status === 404 ? new AssistantNotServedError(message) : new Error(message);
  }
  const status = parseAssistantStatus(await response.json());
  if (!status) throw new Error("Assistant status response was not understood");
  return status;
}

const ROLES = new Set(["system", "user", "assistant"]);

function isUIMessage(value: unknown): value is UIMessage {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.role === "string" &&
    ROLES.has(value.role) &&
    Array.isArray(value.parts) &&
    value.parts.every((part) => isRecord(part) && typeof part.type === "string")
  );
}

/**
 * Stored messages of a chat (`GET /api/assistant/chats/:id`), accepting a bare
 * array or `{ messages }`. Entries that are not messages are dropped; parts are
 * checked only for a `type`, since unknown part types render as nothing.
 */
export function parseChatHistory(body: unknown): UIMessage[] {
  const list = Array.isArray(body) ? body : isRecord(body) ? body.messages : undefined;
  return Array.isArray(list) ? list.filter(isUIMessage) : [];
}

/** What a page chat is about, as the server stored it (repo is the `[[repos]] name`). */
export type ChatSubject =
  | { type: "run"; runId: number; pr?: { repo: string; number: number } }
  | {
      type: "pr";
      repo: string;
      number: number;
      /** GitHub `owner/name` of the repo, when the server knows it (in the chat list). */
      slug?: string;
    }
  | { type: "automation"; automationId: string };

/** Kind of a chat: the workspace assistant, or a page chat about one subject. */
export type ChatKind = "workspace" | "page";

/** One chat of `GET /api/assistant/chats` (and the `chat` of a chat's history). */
export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
  active: boolean;
  kind: ChatKind;
  subject: ChatSubject | null;
}

function parseSubject(value: unknown): ChatSubject | null {
  if (!isRecord(value)) return null;
  if (value.type === "run" && typeof value.runId === "number") {
    const pr =
      isRecord(value.pr) && typeof value.pr.repo === "string" && typeof value.pr.number === "number"
        ? { repo: value.pr.repo, number: value.pr.number }
        : null;
    return { type: "run", runId: value.runId, ...(pr ? { pr } : {}) };
  }
  if (value.type === "pr" && typeof value.repo === "string" && typeof value.number === "number") {
    const slug = typeof value.slug === "string" && value.slug ? value.slug : null;
    return { type: "pr", repo: value.repo, number: value.number, ...(slug ? { slug } : {}) };
  }
  if (value.type === "automation" && typeof value.automationId === "string") {
    return { type: "automation", automationId: value.automationId };
  }
  return null;
}

/** One chat summary, or null when it is not one. Older servers send no kind: workspace. */
export function parseChatSummary(value: unknown): ChatSummary | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  const subject = parseSubject(value.subject);
  return {
    id: value.id,
    title: typeof value.title === "string" ? value.title : "",
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    active: value.active === true,
    kind: value.kind === "page" && subject ? "page" : "workspace",
    subject: value.kind === "page" ? subject : null,
  };
}

/** The `{ chats }` list body. */
export function parseChatList(body: unknown): ChatSummary[] {
  if (!isRecord(body) || !Array.isArray(body.chats)) return [];
  return body.chats.flatMap((chat) => parseChatSummary(chat) ?? []);
}

/** Short badge for a chat's subject: "Run #42", "PR web#7", "Automation nightly". */
export function subjectBadge(subject: ChatSubject): string {
  switch (subject.type) {
    case "run":
      return `Run #${subject.runId}`;
    case "pr":
      return `PR ${subject.repo}#${subject.number}`;
    case "automation":
      return `Automation ${subject.automationId}`;
  }
}

/** The chats the caller may open, or only those about `subject`. */
export async function fetchChats(subject?: SubjectContext): Promise<ChatSummary[]> {
  const response = await assistantFetch(chatsUrl(subject));
  if (!response.ok) throw new Error(`Could not load chats (HTTP ${response.status})`);
  return parseChatList(await response.json());
}

/** All PR chats the caller may open, for grouping per PR row. */
export async function fetchPrChats(): Promise<ChatSummary[]> {
  const response = await assistantFetch(PR_CHATS_URL);
  if (!response.ok) throw new Error(`Could not load chats (HTTP ${response.status})`);
  return parseChatList(await response.json());
}

/**
 * Key matching a PR chat to a PR row: the row's `owner/name` (or the chat's
 * repo name when the server sent no slug) and number, case-insensitive.
 */
export function prChatKey(repo: string, number: number): string {
  return `${repo.toLowerCase()}#${number}`;
}

/** PR chats grouped by {@link prChatKey}, most recent first within each PR. */
export function groupPrChats(chats: ChatSummary[]): Map<string, ChatSummary[]> {
  const groups = new Map<string, ChatSummary[]>();
  for (const chat of chats) {
    if (chat.subject?.type !== "pr") continue;
    const key = prChatKey(chat.subject.slug ?? chat.subject.repo, chat.subject.number);
    groups.set(key, [...(groups.get(key) ?? []), chat]);
  }
  return groups;
}

/** A stored chat: its messages and summary (null for a chat not started yet). */
export interface StoredChat {
  messages: UIMessage[];
  chat: ChatSummary | null;
}

/** A chat's stored messages and summary; an unknown chat (404) is an empty one. */
export async function fetchChat(chatId: string): Promise<StoredChat> {
  const response = await assistantFetch(chatHistoryUrl(chatId));
  if (response.status === 404) return { messages: [], chat: null };
  if (response.status === 403) {
    throw new Error("This chat needs admin access: it is a workspace assistant chat.");
  }
  if (!response.ok) throw new Error(`Could not load the conversation (HTTP ${response.status})`);
  const body = (await response.json()) as unknown;
  return {
    messages: parseChatHistory(body),
    chat: isRecord(body) ? parseChatSummary(body.chat) : null,
  };
}

/** Kill the running turn's harness process; failures are left to `stop()`. */
export async function stopChatTurn(chatId: string): Promise<void> {
  await assistantFetch(chatStopUrl(chatId), { method: "POST" }).catch(() => undefined);
}

export type ProposalStatus =
  | "applied"
  | "rejected"
  | "conflict"
  | "enqueued"
  | "started"
  | "dispatched";

/** What acting on a proposal card led to, shown inline on the card. */
export type ProposalOutcome =
  | {
      status: ProposalStatus;
      message: string;
      detail?: unknown;
      /** Applied by `[assistant] auto_apply` right after the assistant proposed it. */
      autoApplied?: boolean;
      /** The optional PR comment (`dispatched`). */
      url?: string;
      /** The run started from a PR feedback request, once it exists (`dispatched`). */
      runId?: number;
    }
  | { status: "discarded"; message?: string }
  /**
   * The server refused to act (the step failed, or the proposal is no longer
   * pending); the card stays usable. `autoApplied` marks a failed auto-apply.
   */
  | { status: "failed"; message: string; autoApplied?: boolean }
  /** The request did not reach the server. */
  | { status: "error"; message: string };

const APPLY_STATUSES: ReadonlySet<string> = new Set([
  "applied",
  "rejected",
  "conflict",
  "enqueued",
  "started",
  "dispatched",
]);

/**
 * An apply or discard response body, or null when it is neither. An error
 * body (`{ error }`) is a `failed` outcome.
 */
export function parseProposalOutcome(body: unknown): ProposalOutcome | null {
  if (!isRecord(body)) return null;
  if (body.status === undefined && typeof body.error === "string") {
    return {
      status: "failed",
      message: body.error,
      ...(body.autoApplied === true ? { autoApplied: true } : {}),
    };
  }
  if (typeof body.status !== "string") return null;
  if (body.status === "discarded") return { status: "discarded" };
  if (!APPLY_STATUSES.has(body.status)) return null;
  return {
    status: body.status as ProposalStatus,
    message: typeof body.message === "string" ? body.message : "",
    ...(body.detail !== undefined ? { detail: body.detail } : {}),
    ...(body.autoApplied === true ? { autoApplied: true } : {}),
    ...(typeof body.url === "string" && /^https?:\/\//.test(body.url) ? { url: body.url } : {}),
    ...(typeof body.runId === "number" && Number.isSafeInteger(body.runId) && body.runId > 0
      ? { runId: body.runId }
      : {}),
  };
}

/**
 * Edits a task proposal carries into Delegate. Not in the shared contract's
 * response shape: sent as the apply request's JSON body, `{ title, body }`,
 * so the server can delegate the edited text instead of the proposed one.
 */
export interface TaskProposalEdits {
  title: string;
  body: string;
}

/**
 * The edited request of a PR feedback proposal, sent as the apply body
 * `{ body, alsoPostComment }`.
 */
export interface CommentProposalEdits {
  body: string;
  /** Also post the text as a plain PR comment (never mentioning the bot). */
  alsoPostComment?: boolean;
}

async function postProposal(url: string, payload?: object): Promise<ProposalOutcome> {
  try {
    const response = await assistantFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    const body = (await response.json().catch(() => null)) as unknown;
    const outcome = parseProposalOutcome(body);
    if (outcome) return outcome;
    return { status: "error", message: `Request failed (HTTP ${response.status})` };
  } catch (cause) {
    return { status: "error", message: cause instanceof Error ? cause.message : String(cause) };
  }
}

export function applyProposal(
  proposalId: string,
  edits?: TaskProposalEdits | CommentProposalEdits,
) {
  return postProposal(proposalUrl(proposalId, "apply"), edits);
}

export function discardProposal(proposalId: string) {
  return postProposal(proposalUrl(proposalId, "discard"));
}
