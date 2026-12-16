import type { ShareCardKind, ShareWindow } from "@/lib/share-card";

/** Share dialog preset from a `#/stats?share=…&window=…` deep link. */
export interface ShareLink {
  kind: ShareCardKind;
  window: ShareWindow;
}

/** Registry identity of the agent PR whose diff is open. */
export interface PrDiffTarget {
  provider: string;
  repo: string;
  number: number;
  /** Code host URL, to tell apart equal project paths on two hosts. */
  instance?: string;
}

/** Hash routes of the dashboard SPA. */
export type Route =
  | { view: "overview" }
  | { view: "runs" }
  | { view: "run"; id: number }
  | { view: "automations" }
  | { view: "automation"; id: string }
  | { view: "prs" }
  | { view: "pr-diff"; target: PrDiffTarget }
  | { view: "stats"; share?: ShareLink }
  | { view: "logs" }
  | { view: "workspace" }
  | { view: "inbox" }
  | { view: "plans" }
  | { view: "plan"; id: string };

/** Hash of the runs list (the landing `#/` is the overview). */
export const RUNS_HASH = "#/runs";

/** Hash of the notification inbox. */
export const INBOX_HASH = "#/inbox";

/** Hash of the orchestrator plans list. */
export const PLANS_HASH = "#/plans";

/** Hash of one plan's page. */
export function planHash(id: string): string {
  return `#/plans/${encodeURIComponent(id)}`;
}

/** Hash of one run's detail page. */
export function runHash(id: number): string {
  return `#/runs/${id}`;
}

/** Hash route of one automation's detail page. */
export function automationHash(id: string): string {
  return `#/automations/${encodeURIComponent(id)}`;
}

/** Query naming one agent PR, shared by the diff page's hash and its API call. */
export function prDiffQuery(target: PrDiffTarget): string {
  return new URLSearchParams({
    provider: target.provider,
    repo: target.repo,
    number: String(target.number),
    ...(target.instance ? { instance: target.instance } : {}),
  }).toString();
}

/** Hash of one agent PR's diff page. */
export function prDiffHash(target: PrDiffTarget): string {
  return `#/prs/diff?${prDiffQuery(target)}`;
}

function parsePrDiffQuery(query: string): Route {
  const params = new URLSearchParams(query);
  const provider = params.get("provider");
  const repo = params.get("repo");
  const number = Number(params.get("number"));
  if (!provider || !repo || !Number.isSafeInteger(number) || number < 1) return { view: "prs" };
  const instance = params.get("instance");
  return {
    view: "pr-diff",
    target: { provider, repo, number, ...(instance ? { instance } : {}) },
  };
}

const SHARE_KINDS: readonly ShareCardKind[] = ["shipped", "agent-time"];
const SHARE_WINDOWS: readonly ShareWindow[] = ["7d", "30d", "90d", "all"];

/**
 * Deep link that opens Stats with the share dialog on one card, e.g.
 * `#/stats?share=shipped&window=7d`. Linked from outside the dashboard, so
 * keep the format stable.
 */
export function shareHash(link: ShareLink): string {
  return `#/stats?share=${link.kind}&window=${link.window}`;
}

/** The share preset in a stats hash's query, or undefined when absent or invalid. */
function parseShareQuery(query: string): ShareLink | undefined {
  const params = new URLSearchParams(query);
  const kind = params.get("share");
  const window = params.get("window");
  const validKind = SHARE_KINDS.find((option) => option === kind);
  const validWindow = SHARE_WINDOWS.find((option) => option === window);
  return validKind && validWindow ? { kind: validKind, window: validWindow } : undefined;
}

/** Retired hashes and where they now live, so old bookmarks keep working. */
const LEGACY_HASHES: Record<string, string> = {
  // Task activity was folded into the overview's "Active work" section.
  "#/activity": "#/",
};

/** The hash a retired route redirects to, or null when the hash is current. */
export function redirectHash(hash: string): string | null {
  return LEGACY_HASHES[hash] ?? null;
}

/**
 * Parse a location hash into a route. `#/` (and anything unrecognized) is the
 * overview; the runs list lives at `#/runs`.
 */
export function parseHash(hash: string): Route {
  const runMatch = hash.match(/^#\/runs\/(\d+)$/);
  if (runMatch) {
    return { view: "run", id: parseInt(runMatch[1] ?? "0", 10) };
  }
  if (hash === "#/runs") return { view: "runs" };
  const automationMatch = hash.match(/^#\/automations\/(.+)$/);
  if (automationMatch) {
    try {
      return { view: "automation", id: decodeURIComponent(automationMatch[1] ?? "") };
    } catch {
      return { view: "automations" };
    }
  }
  if (hash === "#/automations") return { view: "automations" };
  if (hash === "#/stats") return { view: "stats" };
  if (hash.startsWith("#/stats?")) {
    const share = parseShareQuery(hash.slice("#/stats?".length));
    return share ? { view: "stats", share } : { view: "stats" };
  }
  if (hash === "#/prs") return { view: "prs" };
  if (hash.startsWith("#/prs/diff?")) return parsePrDiffQuery(hash.slice("#/prs/diff?".length));
  if (hash === "#/logs") return { view: "logs" };
  if (hash === "#/workspace") return { view: "workspace" };
  if (hash === INBOX_HASH) return { view: "inbox" };
  if (hash === PLANS_HASH) return { view: "plans" };
  const planMatch = hash.match(/^#\/plans\/(.+)$/);
  if (planMatch) {
    try {
      return { view: "plan", id: decodeURIComponent(planMatch[1] ?? "") };
    } catch {
      return { view: "plans" };
    }
  }
  return { view: "overview" };
}
