/**
 * Dashboard assistant API.
 *
 * | Method | Path                              | Access | Purpose                                         |
 * | ------ | --------------------------------- | ------ | ----------------------------------------------- |
 * | GET    | `/api/assistant/status`           | read   | enabled, harness, reason, supported, paused     |
 * | GET    | `/api/assistant/chats`            | read   | `{ chats }`, most recent first                  |
 * | GET    | `/api/assistant/chats/:id`        | read   | `{ chat, messages }` (stored `UIMessage[]`)     |
 * | POST   | `/api/assistant/chat`             | admin  | start a turn; AI SDK UI message stream (SSE)    |
 * | GET    | `/api/assistant/chat/:id/stream`  | admin  | replay + follow the running reply, or 204       |
 * | POST   | `/api/assistant/chat/:id/stop`    | admin  | kill the running turn, `{ stopped }`            |
 *
 * Chatting runs a harness that can use a shell on the worker host, so the
 * chat, stream and stop routes need `admin`. The levels are declared in
 * {@link ASSISTANT_ROUTES} only.
 */

import type { ApiResponse } from "../observability/dashboard-api";
import type { AssistantService } from "./service";
import type { AssistantChat } from "./store";
import { isAssistantId, parseChatRequest } from "./ui-message";

/** Dashboard access a route needs. */
type AccessLevel = "read" | "admin";

interface AssistantRoute {
  method: "GET" | "POST";
  pattern: RegExp;
  level: AccessLevel;
  handle: (match: RegExpMatchArray, request: Request) => Promise<Response> | Response;
}

/** Chat summary for the list and detail responses (no internal paths). */
interface ChatSummary {
  id: string;
  title: string;
  harness: string | null;
  createdAt: number;
  updatedAt: number;
  /** A reply is running in this dashboard process (reconnect with `/stream`). */
  active: boolean;
}

function json(payload: ApiResponse): Response {
  return new Response(JSON.stringify(payload.body), {
    status: payload.status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Access check for a route. The dashboard only serves loopback and
 * explicitly trusted origins today, and loopback is always admin.
 *
 * TODO(local-dashboard-access-control-caller-identity): enforce `level`
 * through that task's `requireLevel` once it lands; the levels themselves are
 * already declared in {@link ASSISTANT_ROUTES}.
 */
function authorize(_level: AccessLevel, _request: Request): Response | null {
  return null;
}

/** Routes `/api/assistant/*` requests to an {@link AssistantService}. */
export class AssistantRoutes {
  private readonly routes: AssistantRoute[];

  constructor(private readonly service: AssistantService) {
    this.routes = ASSISTANT_ROUTES(this);
  }

  /**
   * Handle an `/api/assistant/*` request that already passed the dashboard
   * request guard; null when the path is not an assistant route.
   */
  async route(request: Request, pathname: string): Promise<Response | null> {
    if (!pathname.startsWith("/api/assistant/")) return null;
    const sameMethod = this.routes.filter((route) => route.method === request.method);
    for (const route of sameMethod) {
      const match = pathname.match(route.pattern);
      if (!match) continue;
      const denied = authorize(route.level, request);
      if (denied) return denied;
      return route.handle(match, request);
    }
    if (this.routes.some((route) => route.pattern.test(pathname))) {
      return json({ status: 405, body: { error: "method not allowed" } });
    }
    return null;
  }

  async status(): Promise<Response> {
    return json({ status: 200, body: await this.service.status() });
  }

  listChats(): Response {
    const chats = this.service.store.listChats().map((chat) => this.summary(chat));
    return json({ status: 200, body: { chats } });
  }

  getChat(chatId: string): Response {
    if (!isAssistantId(chatId)) return json({ status: 400, body: { error: "invalid chat id" } });
    const chat = this.service.store.getChat(chatId);
    if (!chat) return json({ status: 404, body: { error: "chat not found" } });
    const messages = this.service.store.listMessages(chatId);
    return json({ status: 200, body: { chat: this.summary(chat), messages } });
  }

  async chat(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ status: 400, body: { error: "request body must be valid JSON" } });
    }
    const parsed = parseChatRequest(body);
    if (!parsed.ok) return json({ status: 400, body: { error: parsed.error } });
    return this.service.startTurn(parsed.value);
  }

  stream(chatId: string): Response {
    if (!isAssistantId(chatId)) return json({ status: 400, body: { error: "invalid chat id" } });
    return this.service.reconnect(chatId) ?? new Response(null, { status: 204 });
  }

  stop(chatId: string): Response {
    if (!isAssistantId(chatId)) return json({ status: 400, body: { error: "invalid chat id" } });
    return json({ status: 200, body: { stopped: this.service.stop(chatId) } });
  }

  private summary(chat: AssistantChat): ChatSummary {
    return {
      id: chat.id,
      title: chat.title,
      harness: chat.harness,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      active: this.service.isActive(chat.id),
    };
  }
}

/** Route table: the single place assistant access levels are declared. */
const ASSISTANT_ROUTES = (routes: AssistantRoutes): AssistantRoute[] => [
  {
    method: "GET",
    pattern: /^\/api\/assistant\/status$/,
    level: "read",
    handle: () => routes.status(),
  },
  {
    method: "GET",
    pattern: /^\/api\/assistant\/chats$/,
    level: "read",
    handle: () => routes.listChats(),
  },
  {
    method: "GET",
    pattern: /^\/api\/assistant\/chats\/([^/]+)$/,
    level: "read",
    handle: (match) => routes.getChat(match[1]),
  },
  {
    method: "POST",
    pattern: /^\/api\/assistant\/chat$/,
    level: "admin",
    handle: (_match, request) => routes.chat(request),
  },
  {
    method: "GET",
    pattern: /^\/api\/assistant\/chat\/([^/]+)\/stream$/,
    level: "admin",
    handle: (match) => routes.stream(match[1]),
  },
  {
    method: "POST",
    pattern: /^\/api\/assistant\/chat\/([^/]+)\/stop$/,
    level: "admin",
    handle: (match) => routes.stop(match[1]),
  },
];
