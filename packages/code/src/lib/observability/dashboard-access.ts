/**
 * Dashboard access control: who a request comes from ({@link DashboardCaller})
 * and what it may do ({@link DashboardAccessLevel}).
 *
 * Levels are ordered `read < act < admin`:
 * - `read`: every GET, plus marking notifications read;
 * - `act`: queue, retry, and cancel work, run automations, report problems,
 *   resolve and mute notifications (a muted group stops desktop/Slack/webhook
 *   delivery for everyone, not just this inbox);
 * - `admin`: change the worker's configuration (assistant config proposals,
 *   adding an automation pack, pausing an automation)
 *   and use the workspace assistant. Assistant chats about one run, PR or
 *   automation (page chats) need `admin` too, unless `page_chat_level = "act"`
 *   lowers them (checked per chat in the assistant routes).
 *
 * Grants come from `[dashboard.access]` (see {@link DashboardAccessSettings}):
 * a local caller is always admin, a token has the level it was created with,
 * a Tailscale caller gets the highest level whose list names its login or
 * `"*"`, and an anonymous remote caller only levels that list `"*"`.
 *
 * Every route's required level is declared once, in
 * {@link DASHBOARD_ROUTE_LEVELS}; the server checks it before dispatching.
 */

/** Permission levels, lowest first. */
export const DASHBOARD_ACCESS_LEVELS = ["read", "act", "admin"] as const;

export type DashboardAccessLevel = (typeof DASHBOARD_ACCESS_LEVELS)[number];

/** Type guard for a level name. */
export function isDashboardAccessLevel(value: unknown): value is DashboardAccessLevel {
  return (
    typeof value === "string" && (DASHBOARD_ACCESS_LEVELS as readonly string[]).includes(value)
  );
}

/** The caller a dashboard request resolved to. */
export type DashboardCaller =
  | { kind: "local" }
  | { kind: "tailscale"; login: string; name: string }
  | { kind: "token"; tokenId: string; label: string; level: DashboardAccessLevel }
  | { kind: "remote-anonymous"; origin: string };

/**
 * `[dashboard.access]`: who gets each level. Entries are Tailscale logins
 * (matched case-insensitively) or `"*"` for anyone the Host/Origin checks let
 * through. Loopback callers are always admin and need no entry.
 */
export interface DashboardAccessSettings {
  read: string[];
  act: string[];
  admin: string[];
  /** Level page chats need (`page_chat_level`); `admin` unless the owner opts down. */
  pageChatLevel: DashboardPageChatLevel;
}

/** Levels `page_chat_level` accepts. */
export const DASHBOARD_PAGE_CHAT_LEVELS = ["admin", "act"] as const;

export type DashboardPageChatLevel = (typeof DASHBOARD_PAGE_CHAT_LEVELS)[number];

/** Defaults: `read` and `act` open to everyone; admin and page chats stay loopback-only. */
export function defaultDashboardAccessSettings(): DashboardAccessSettings {
  return { read: ["*"], act: ["*"], admin: [], pageChatLevel: "admin" };
}

function rank(level: DashboardAccessLevel): number {
  return DASHBOARD_ACCESS_LEVELS.indexOf(level);
}

/** Whether `granted` covers `required`. A missing grant covers nothing. */
export function levelSatisfies(
  granted: DashboardAccessLevel | null,
  required: DashboardAccessLevel,
): boolean {
  return granted !== null && rank(granted) >= rank(required);
}

function listGrants(entries: readonly string[], login: string | null): boolean {
  return entries.some(
    (entry) => entry === "*" || (login !== null && entry.toLowerCase() === login.toLowerCase()),
  );
}

/**
 * The level a caller holds under the given settings, or null for no access.
 *
 * @param caller - Resolved caller
 * @param settings - `[dashboard.access]` (live; re-read per request)
 */
export function dashboardAccessLevel(
  caller: DashboardCaller,
  settings: DashboardAccessSettings,
): DashboardAccessLevel | null {
  if (caller.kind === "local") return "admin";
  if (caller.kind === "token") return caller.level;
  const login = caller.kind === "tailscale" ? caller.login : null;
  for (const level of [...DASHBOARD_ACCESS_LEVELS].reverse()) {
    if (listGrants(settings[level], login)) return level;
  }
  return null;
}

/** 403 body for a caller below a route's level. */
export interface DashboardAccessDenied {
  status: 403;
  body: { error: string; requiredLevel: DashboardAccessLevel };
}

/** Hint shown to remote callers that lack a level. */
export const DASHBOARD_ACCESS_HINT =
  "ask the worker owner to add your Tailscale login to [dashboard.access]";

/**
 * Check a caller against the level a route needs. Routes added later (the
 * assistant, `/mcp`) declare their level in {@link DASHBOARD_ROUTE_LEVELS};
 * call this directly only for a check inside a handler.
 *
 * @param caller - Resolved caller
 * @param required - The level needed
 * @param settings - Live `[dashboard.access]` (defaults when omitted)
 * @returns null when allowed, else the 403 response to send
 */
export function requireLevel(
  caller: DashboardCaller,
  required: DashboardAccessLevel,
  settings: DashboardAccessSettings = defaultDashboardAccessSettings(),
): DashboardAccessDenied | null {
  if (levelSatisfies(dashboardAccessLevel(caller, settings), required)) return null;
  const hint =
    caller.kind === "token"
      ? "create a token with a higher --level"
      : caller.kind === "tailscale"
        ? DASHBOARD_ACCESS_HINT
        : "open the dashboard on the worker's machine, use an access token, or sign in through Tailscale Serve";
  return {
    status: 403,
    body: {
      error: `forbidden: this action needs ${required} access (${hint})`,
      requiredLevel: required,
    },
  };
}

/** HTTP methods a route level can be declared for (HEAD is checked as GET). */
export type DashboardRouteMethod = "GET" | "POST" | "PATCH" | "DELETE";

/** Required level of one route; `public` routes skip the level check. */
export interface DashboardRouteLevel {
  method: DashboardRouteMethod;
  pattern: RegExp;
  level: DashboardAccessLevel | "public";
}

/**
 * Every route's required level, in one place. GET routes not listed need
 * `read`; POST, PATCH, and DELETE routes not listed need `admin`, so a write
 * route added without an entry is locked to the worker owner instead of
 * opened to everyone.
 */
export const DASHBOARD_ROUTE_LEVELS: readonly DashboardRouteLevel[] = [
  // The UI asks who it is talking to before it knows its level.
  { method: "GET", pattern: /^\/api\/access\/me$/, level: "public" },
  // Notifications: marking read only changes this inbox's unread state.
  { method: "POST", pattern: /^\/api\/notifications\/[^/]+\/read$/, level: "read" },
  { method: "POST", pattern: /^\/api\/notifications\/read-all$/, level: "read" },
  // Muting stops the group's delivery (desktop, Slack, webhook) for everyone.
  { method: "POST", pattern: /^\/api\/notifications\/(mute|unmute)$/, level: "act" },
  { method: "POST", pattern: /^\/api\/notifications\/[^/]+\/resolve$/, level: "act" },
  // Work: queue, retry, cancel, run now, report problems.
  { method: "POST", pattern: /^\/api\/tasks$/, level: "act" },
  { method: "POST", pattern: /^\/api\/tasks\/[^/]+\/cancel$/, level: "act" },
  { method: "PATCH", pattern: /^\/api\/tasks\/[^/]+$/, level: "act" },
  { method: "POST", pattern: /^\/api\/tasks\/[^/]+\/resume$/, level: "act" },
  { method: "POST", pattern: /^\/api\/harnesses\/[^/]+\/clear-limit$/, level: "act" },
  { method: "POST", pattern: /^\/api\/runs\/[^/]+\/retry$/, level: "act" },
  // Run suggestions: dismissing or reopening one is `act`, like delegating it
  // (POST /api/tasks). Reading them is the default `read`.
  {
    method: "POST",
    pattern: /^\/api\/runs\/[^/]+\/suggestions\/[^/]+\/(dismiss|reopen)$/,
    level: "act",
  },
  // Advisor findings: the same decision about a finding.
  {
    method: "POST",
    pattern: /^\/api\/advisor\/findings\/[^/]+\/(dismiss|fixed|reopen)$/,
    level: "act",
  },
  // Enabling a suggested feature changes workspace.toml; its preview quotes the file.
  { method: "GET", pattern: /^\/api\/advisor\/opportunities\/[^/]+\/change$/, level: "admin" },
  { method: "POST", pattern: /^\/api\/advisor\/opportunities\/[^/]+\/enable$/, level: "admin" },
  { method: "POST", pattern: /^\/api\/automations\/[^/]+\/(run|trial)$/, level: "act" },
  // Adding or pausing an automation changes workspace.toml.
  { method: "POST", pattern: /^\/api\/automations$/, level: "admin" },
  { method: "POST", pattern: /^\/api\/automations\/[^/]+\/pause$/, level: "admin" },
  { method: "POST", pattern: /^\/api\/runs\/[^/]+\/report\/preview$/, level: "act" },
  { method: "POST", pattern: /^\/api\/reports(\/preview)?$/, level: "act" },
  // Plans: enqueueing a plan delegates its tasks and cancelling withdraws them,
  // both `act` like the task buttons; reading a plan needs only `read`.
  { method: "POST", pattern: /^\/api\/plans\/[^/]+\/(enqueue|cancel|pause|resume)$/, level: "act" },
  // Answering the supervisor's question steers what it does next, like Apply.
  { method: "POST", pattern: /^\/api\/plans\/[^/]+\/questions\/\d+\/answer$/, level: "act" },
  { method: "POST", pattern: /^\/api\/plans\/[^/]+\/questions\/\d+\/dismiss$/, level: "act" },
  // Assistant proposals: delegating a proposed task or running a proposed
  // automation is `act`, like the same buttons elsewhere. Applying or
  // discarding a config proposal needs admin, checked in the handler once
  // the proposal's kind is known.
  {
    method: "POST",
    pattern: /^\/api\/assistant\/proposals\/[^/]+\/(apply|discard)$/,
    level: "act",
  },
  // Assistant: chatting runs a harness with a shell on the worker host. Page
  // chats (about one run, PR or automation) need `page_chat_level` (admin by default), workspace chats admin;
  // one URL serves both kinds, so the assistant routes check the chat's own
  // level once the chat is known, and list only the chats a caller may open.
  {
    method: "GET",
    pattern: /^\/api\/assistant\/(status|chats|chats\/[^/]+|chat\/[^/]+\/stream)$/,
    level: "act",
  },
  { method: "POST", pattern: /^\/api\/assistant\/(chat|chat\/[^/]+\/stop)$/, level: "act" },
  // Any other assistant path is admin-only, GETs included (no `read` default).
  { method: "GET", pattern: /^\/api\/assistant\//, level: "admin" },
  { method: "POST", pattern: /^\/api\/assistant\//, level: "admin" },
];

/**
 * The level a request needs (see {@link DASHBOARD_ROUTE_LEVELS}).
 *
 * @param method - HTTP method
 * @param pathname - URL path under `/api`
 * @param routes - Route table (tests pass their own)
 */
export function requiredDashboardLevel(
  method: string,
  pathname: string,
  routes: readonly DashboardRouteLevel[] = DASHBOARD_ROUTE_LEVELS,
): DashboardAccessLevel | "public" {
  const upper = method.toUpperCase();
  const normalized = upper === "HEAD" ? "GET" : upper;
  const entry = routes.find((route) => route.method === normalized && route.pattern.test(pathname));
  if (entry) return entry.level;
  return normalized === "GET" ? "read" : "admin";
}

/**
 * Audit label for actions a caller takes, stored in existing `actor` fields:
 * `dashboard:local`, `dashboard:<login>`, `dashboard:token:<label>`, or
 * `dashboard:remote`.
 */
export function dashboardCallerActor(caller: DashboardCaller): string {
  switch (caller.kind) {
    case "local":
      return "dashboard:local";
    case "tailscale":
      return `dashboard:${caller.login}`;
    case "token":
      return `dashboard:token:${caller.label}`;
    case "remote-anonymous":
      return "dashboard:remote";
  }
}

/** `GET /api/access/me` body. */
export interface DashboardAccessMeResponse {
  caller: DashboardCaller;
  level: DashboardAccessLevel | null;
  /** Level page chats need on this worker (the UI hides Ask below it). */
  pageChatLevel: DashboardPageChatLevel;
}
