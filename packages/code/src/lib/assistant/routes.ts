/**
 * Dashboard assistant API. The dashboard server checks each route's level in
 * `DASHBOARD_ROUTE_LEVELS` before routing here: every assistant route needs
 * `act`. One URL serves both chat kinds, so the kind's own level is checked
 * here once the chat is known: a workspace chat (create, read, stream, stop)
 * needs `admin`, a page chat `[dashboard.access] page_chat_level` (`admin` by
 * default). A caller without `admin` who starts a chat from an Orchestrator page
 * gets a page chat with the plan tools only, so it needs the page-chat level.
 * Applying or discarding a config proposal needs `admin` too; task and PR
 * feedback proposals need the page-chat level.
 *
 * | Method | Path                              | Purpose                                         |
 * | ------ | --------------------------------- | ----------------------------------------------- |
 * | GET    | `/api/assistant/status`           | enabled, harness, reason, paused, sandbox       |
 * | GET    | `/api/assistant/chats`            | `{ chats }`, most recent first (`?subject=`, `?subjectType=`) |
 * | GET    | `/api/assistant/chats/:id`        | `{ chat, messages }` (stored `UIMessage[]`)     |
 * | POST   | `/api/assistant/chat`             | start a turn; AI SDK UI message stream (SSE)    |
 * | GET    | `/api/assistant/chat/:id/stream`  | replay + follow the running reply, or 204       |
 * | POST   | `/api/assistant/chat/:id/stop`    | kill the running turn, `{ stopped }`            |
 * | POST   | `/api/assistant/proposals/:id/apply`   | apply (task: optional `{ title, body }`)   |
 * | POST   | `/api/assistant/proposals/:id/discard` | discard, `{ status: "discarded" }`         |
 */

import type { ApiResponse } from "../observability/dashboard-api";
import { dashboardCallerActor, levelSatisfies } from "../observability/dashboard-access";
import type {
  DashboardAccessLevel,
  DashboardCaller,
  DashboardPageChatLevel,
} from "../observability/dashboard-access";
import { parseApplyEdits } from "./proposal-actions";
import type { AssistantService } from "./service";
import type { AssistantChat } from "./store";
import { isSubjectWireContext, parseWireContext, repoSlugsByName } from "./subject";
import type { ChatKind, ChatSubject } from "./subject";
import { isAssistantId, parseChatRequest } from "./ui-message";

/** Who is calling, as the dashboard's access gate resolved it. */
export interface AssistantRequestAccess {
  caller: DashboardCaller;
  level: DashboardAccessLevel | null;
  /** Level page chats need (`[dashboard.access] page_chat_level`). */
  pageChatLevel: DashboardPageChatLevel;
}

/** Loopback caller (tests, and callers that skip the gate). */
const LOCAL_ACCESS: AssistantRequestAccess = {
  caller: { kind: "local" },
  level: "admin",
  pageChatLevel: "admin",
};

interface AssistantRoute {
  method: "GET" | "POST";
  pattern: RegExp;
  handle: (
    match: RegExpMatchArray,
    request: Request,
    access: AssistantRequestAccess,
  ) => Promise<Response> | Response;
}

/** The level a chat kind needs: workspace chats are admin-only, page chats `page_chat_level`. */
export function chatKindLevel(
  kind: ChatKind,
  access: AssistantRequestAccess,
): DashboardAccessLevel {
  return kind === "workspace" ? "admin" : access.pageChatLevel;
}

function mayUseKind(kind: ChatKind, access: AssistantRequestAccess): boolean {
  return levelSatisfies(access.level, chatKindLevel(kind, access));
}

/** The chat kinds a caller may use. */
function allowedKinds(access: AssistantRequestAccess): ChatKind[] {
  return (["workspace", "page"] as const).filter((kind) => mayUseKind(kind, access));
}

/** 403 for a caller below a chat kind's level. */
function kindForbidden(kind: ChatKind, access: AssistantRequestAccess): Response {
  const level = chatKindLevel(kind, access);
  return json({
    status: 403,
    body: {
      error:
        kind === "workspace"
          ? "forbidden: the workspace assistant needs admin access; use Ask on a run or PR to discuss it"
          : `forbidden: chats about a run, PR or plan need ${level} access`,
      requiredLevel: level,
    },
  });
}

/** Proposal ids are `p_` + hex (see `ProposalStore`); anything else is refused early. */
const PROPOSAL_ID = /^p_[0-9a-f]{1,64}$/;

/** Chat summary for the list and detail responses (no internal paths). */
interface ChatSummary {
  id: string;
  title: string;
  harness: string | null;
  createdAt: number;
  updatedAt: number;
  /** A reply is running in this dashboard process (reconnect with `/stream`). */
  active: boolean;
  /** `workspace`, or `page` for a chat about one run, PR or automation. */
  kind: ChatKind;
  /**
   * What a page chat is about; null for workspace chats. In the list, a PR
   * subject also carries its repo's GitHub `slug` (`owner/name`).
   */
  subject: (ChatSubject & { slug?: string }) | null;
}

const SUBJECT_TYPES: readonly ChatSubject["type"][] = ["run", "pr", "automation"];

function json(payload: ApiResponse): Response {
  return new Response(JSON.stringify(payload.body), {
    status: payload.status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Routes `/api/assistant/*` requests to an {@link AssistantService}. */
export class AssistantRoutes {
  private readonly routes: AssistantRoute[];

  constructor(private readonly service: AssistantService) {
    this.routes = ASSISTANT_ROUTES(this);
  }

  /**
   * Handle an `/api/assistant/*` request that already passed the dashboard
   * request guard and its route level check (`act`); null when the path is
   * not an assistant route.
   */
  async route(
    request: Request,
    pathname: string,
    access: AssistantRequestAccess = LOCAL_ACCESS,
  ): Promise<Response | null> {
    if (!pathname.startsWith("/api/assistant/")) return null;
    const sameMethod = this.routes.filter((route) => route.method === request.method);
    for (const route of sameMethod) {
      const match = pathname.match(route.pattern);
      if (match) return route.handle(match, request, access);
    }
    if (this.routes.some((route) => route.pattern.test(pathname))) {
      return json({ status: 405, body: { error: "method not allowed" } });
    }
    return null;
  }

  async status(): Promise<Response> {
    return json({ status: 200, body: await this.service.status() });
  }

  /**
   * The chats the caller may open, most recent first; `?subject=<context
   * JSON>` (a run, PR or automation context) lists only the chats about it.
   */
  listChats(
    params: URLSearchParams = new URLSearchParams(),
    access: AssistantRequestAccess = LOCAL_ACCESS,
  ): Response {
    const kinds = allowedKinds(access);
    const subjectType = params.get("subjectType");
    if (subjectType !== null && !SUBJECT_TYPES.includes(subjectType as ChatSubject["type"])) {
      return json({ status: 400, body: { error: "subjectType must be run, pr or automation" } });
    }
    const rawSubject = params.get("subject");
    let subject: ChatSubject | undefined;
    if (rawSubject !== null) {
      const parsed = parseSubjectParam(rawSubject);
      if (!parsed.ok) return json({ status: 400, body: { error: parsed.error } });
      const resolved = this.service.resolveSubject(parsed.value);
      if (!resolved) return json({ status: 200, body: { chats: [] } });
      subject = resolved;
    }
    const listed = this.service.store.listChats({
      kinds,
      ...(subject ? { subject } : {}),
      ...(subjectType ? { subjectType: subjectType as ChatSubject["type"] } : {}),
    });
    // One config read for the whole list, only when it has PR chats.
    const slugs = listed.some((chat) => chat.subject?.type === "pr")
      ? repoSlugsByName(this.service.workspaceDir)
      : undefined;
    const chats = listed.map((chat) => this.summary(chat, slugs));
    return json({ status: 200, body: { chats } });
  }

  getChat(chatId: string, access: AssistantRequestAccess = LOCAL_ACCESS): Response {
    if (!isAssistantId(chatId)) return json({ status: 400, body: { error: "invalid chat id" } });
    const chat = this.service.store.getChat(chatId);
    if (!chat) return json({ status: 404, body: { error: "chat not found" } });
    if (!mayUseKind(chat.kind, access)) return kindForbidden(chat.kind, access);
    const messages = this.service.store.listMessages(chatId);
    return json({ status: 200, body: { chat: this.summary(chat), messages } });
  }

  async chat(request: Request, access: AssistantRequestAccess = LOCAL_ACCESS): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ status: 400, body: { error: "request body must be valid JSON" } });
    }
    const parsed = parseChatRequest(body);
    if (!parsed.ok) return json({ status: 400, body: { error: parsed.error } });
    // A caller who may use no chat kind learns nothing about runs or PRs.
    if (allowedKinds(access).length === 0) return kindForbidden("page", access);
    const target = this.service.chatTarget(parsed.value, {
      confined: !mayUseKind("workspace", access),
    });
    if (!target.ok) return json({ status: 400, body: { error: target.error } });
    const { kind } = target.target;
    if (!mayUseKind(kind, access)) return kindForbidden(kind, access);
    return this.service.startTurn(
      parsed.value,
      { actor: dashboardCallerActor(access.caller) },
      target.target,
    );
  }

  /**
   * Whether the caller may use a stored chat. A chat that does not exist yet
   * (a drawer probing for a running reply) is allowed: there is nothing to see.
   */
  private chatAccess(chatId: string, access: AssistantRequestAccess): Response | null {
    const chat = this.service.store.getChat(chatId);
    if (!chat || mayUseKind(chat.kind, access)) return null;
    return kindForbidden(chat.kind, access);
  }

  /**
   * Apply or discard a proposal. Every kind needs `act`; config proposals
   * need `admin`.
   */
  async proposalAction(
    proposalId: string,
    action: "apply" | "discard",
    request: Request,
    access: AssistantRequestAccess,
  ): Promise<Response> {
    if (!PROPOSAL_ID.test(proposalId)) {
      return json({ status: 400, body: { error: "invalid proposal id" } });
    }
    const proposal = this.service.proposals.get(proposalId);
    if (!proposal) return json({ status: 404, body: { error: `No proposal ${proposalId}.` } });
    // The route table already stops read callers; asking again keeps a proposal
    // (a PR change request sent to the worker, say) from depending on it.
    if (!levelSatisfies(access.level, "act")) {
      return json({
        status: 403,
        body: { error: "forbidden: applying a proposal needs act access", requiredLevel: "act" },
      });
    }
    if (proposal.kind === "workspace_config" && !levelSatisfies(access.level, "admin")) {
      return json({
        status: 403,
        body: {
          error: "forbidden: changing the workspace config needs admin access",
          requiredLevel: "admin",
        },
      });
    }
    // Task, automation and PR-feedback proposals come out of chats, so they
    // need the level page chats do (`act` only when the owner lowered it).
    if (!levelSatisfies(access.level, access.pageChatLevel)) {
      return json({
        status: 403,
        body: {
          error: `forbidden: applying assistant proposals needs ${access.pageChatLevel} access`,
          requiredLevel: access.pageChatLevel,
        },
      });
    }
    const actor = dashboardCallerActor(access.caller);
    if (action === "discard") return json(this.service.proposals.discard(proposalId, actor));
    const edits = parseApplyEdits(proposal.kind, await readOptionalJson(request));
    if (!edits.ok) return json({ status: 400, body: { error: edits.error } });
    const result: ApiResponse = await this.service.proposals.apply(proposalId, {
      actor,
      ...edits.edits,
    });
    return json(result);
  }

  stream(chatId: string, access: AssistantRequestAccess = LOCAL_ACCESS): Response {
    if (!isAssistantId(chatId)) return json({ status: 400, body: { error: "invalid chat id" } });
    const forbidden = this.chatAccess(chatId, access);
    if (forbidden) return forbidden;
    return this.service.reconnect(chatId) ?? new Response(null, { status: 204 });
  }

  stop(chatId: string, access: AssistantRequestAccess = LOCAL_ACCESS): Response {
    if (!isAssistantId(chatId)) return json({ status: 400, body: { error: "invalid chat id" } });
    const forbidden = this.chatAccess(chatId, access);
    if (forbidden) return forbidden;
    return json({ status: 200, body: { stopped: this.service.stop(chatId) } });
  }

  private summary(chat: AssistantChat, slugs?: Map<string, string>): ChatSummary {
    const slug =
      chat.subject?.type === "pr" ? slugs?.get(chat.subject.repo.toLowerCase()) : undefined;
    return {
      id: chat.id,
      title: chat.title,
      harness: chat.harness,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      active: this.service.isActive(chat.id),
      kind: chat.kind,
      subject: chat.subject && slug ? { ...chat.subject, slug } : chat.subject,
    };
  }
}

/** Parse `?subject=`: a page context as JSON (`{"kind":"pr","repo":"web","number":7}`). */
function parseSubjectParam(
  raw: string,
):
  | { ok: true; value: Parameters<AssistantService["resolveSubject"]>[0] }
  | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: "subject must be a JSON page context" };
  }
  const parsed = parseWireContext(value);
  if (!parsed.ok) return { ok: false, error: `invalid subject: ${parsed.error}` };
  if (!isSubjectWireContext(parsed.value)) {
    return { ok: false, error: "subject must be a run, pr or automation" };
  }
  return { ok: true, value: parsed.value };
}

/** JSON body of a request, or undefined when it has none (or it is not JSON). */
async function readOptionalJson(request: Request): Promise<unknown> {
  const text = await request.text().catch(() => "");
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON: parsed as a non-object, so the request is refused.
    return text;
  }
}

/** Route table (access levels live in `DASHBOARD_ROUTE_LEVELS`). */
const ASSISTANT_ROUTES = (routes: AssistantRoutes): AssistantRoute[] => [
  {
    method: "GET",
    pattern: /^\/api\/assistant\/status$/,
    handle: () => routes.status(),
  },
  {
    method: "GET",
    pattern: /^\/api\/assistant\/chats$/,
    handle: (_match, request, access) =>
      routes.listChats(new URL(request.url).searchParams, access),
  },
  {
    method: "GET",
    pattern: /^\/api\/assistant\/chats\/([^/]+)$/,
    handle: (match, _request, access) => routes.getChat(match[1], access),
  },
  {
    method: "POST",
    pattern: /^\/api\/assistant\/chat$/,
    handle: (_match, request, access) => routes.chat(request, access),
  },
  {
    method: "GET",
    pattern: /^\/api\/assistant\/chat\/([^/]+)\/stream$/,
    handle: (match, _request, access) => routes.stream(match[1], access),
  },
  {
    method: "POST",
    pattern: /^\/api\/assistant\/chat\/([^/]+)\/stop$/,
    handle: (match, _request, access) => routes.stop(match[1], access),
  },
  {
    method: "POST",
    pattern: /^\/api\/assistant\/proposals\/([^/]+)\/(apply|discard)$/,
    handle: (match, request, access) =>
      routes.proposalAction(match[1], match[2] as "apply" | "discard", request, access),
  },
];
