/** The advisor: recurring problems in the recorded history, what is worth trying, and what added automations delivered. */

import type { RunStatus } from "./api";

export type AdvisorSeverity = "info" | "warning";
const ADVISOR_STATUSES = ["open", "dismissed", "fixed", "resolved"] as const;
/** `fixed`: marked as fixed, with too few later runs to tell. */
export type AdvisorStatus = (typeof ADVISOR_STATUSES)[number];

/** A run or a scheduled job (by its dashboard id) that shows the problem. */
export type AdvisorEvidence = { runId: number } | { automationId: string };

export interface AdvisorFinding {
  /** `<check>:<subject>`, stable between evaluations. */
  key: string;
  check: string;
  severity: AdvisorSeverity;
  status: AdvisorStatus;
  title: string;
  /** The numbers behind the finding, as a sentence. */
  detail: string;
  evidence: AdvisorEvidence[];
  /** Path on devintern.com. */
  docsPath?: string;
  firstSeenAt: number;
  /** When it last opened; absent while resolved or fixed, and until the worker stored a new opening. */
  openedAt?: number;
  lastSeenAt: number;
  dismissedReason?: string;
  /** When it was marked as fixed; since then only later runs count, whatever its status. */
  fixedAt?: number;
  /** Runs since `fixedAt`; only while the status is `fixed`. */
  laterRuns?: number;
}

/** A check that could not judge the workspace, or one subject of it, and why. */
export interface AdvisorSkippedCheck {
  check: string;
  /** Set when only this subject was skipped; the check judged others. */
  key?: string;
  reason: string;
}

/** Something a repository could gain from. Not a problem: it has no severity. */
export interface AdvisorOpportunity {
  /** `pack:<packId>:<repo>` for a pack, `feature:<name>` for a worker feature, else `<check>:<subject>`. */
  key: string;
  status: "open" | "dismissed" | "resolved";
  repo: string;
  title: string;
  /** Names the evidence in the repository or in the recorded history. */
  detail: string;
  /** Newer servers may send other kinds; those get no button. */
  action: { kind: string; packId?: string; repos?: string[] };
  /** What the worker host needs for it. */
  requires?: string[];
  /** Path on devintern.com. */
  docsPath?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  dismissedReason?: string;
  /** Latest trial of the suggested pack in this repository. */
  latestTrial?: { runId: number; status: RunStatus; startedAt: number };
}

/** The pack an opportunity offers to add, or null for any other action. */
export function addPackAction({
  action,
  repo,
}: AdvisorOpportunity): { packId: string; repo: string } | null {
  return action.kind === "add_pack" && action.packId ? { packId: action.packId, repo } : null;
}

/** Every repository an opportunity is about. */
export function opportunityRepos({ action, repo }: AdvisorOpportunity): string[] {
  return action.kind === "config_change" && action.repos?.length ? action.repos : [repo];
}

/** What an automation added from a pack delivered since `addedAt`. */
export interface AutomationResult {
  /** `automation-result:<automationId>`. */
  key: string;
  status: "open" | "dismissed";
  automationId: string;
  /** `Docs drift on web-app`. */
  title: string;
  /** `3 PRs merged, 1 open`. */
  detail: string;
  addedAt: number;
  dismissedReason?: string;
}

/** `GET /api/advisor?all=true`. */
export interface AdvisorResponse {
  evaluatedAt: number;
  windowDays: number;
  findings: AdvisorFinding[];
  skipped: AdvisorSkippedCheck[];
  /** Checks there are; absent on older servers. */
  checkCount?: number;
  /** There is no worker database yet. */
  notEvaluated?: true;
  /** A few open ones and every closed one; absent when they could not be evaluated. */
  opportunities?: AdvisorOpportunity[];
  /** Open opportunities left out of the list. */
  moreOpportunities?: number;
  /** A few open ones and every dismissed one; absent when they could not be counted. */
  results?: AutomationResult[];
}

/** Findings of every status; the views filter, so they share one recording in the demo. */
export const ADVISOR_URL = "/api/advisor?all=true";

/** Findings change slowly, and every read evaluates the checks. */
export const ADVISOR_POLL_MS = 60_000;

/** Dispatched after anything the advisor lists changed, so its lists reload at once. */
export const ADVISOR_CHANGED_EVENT = "devintern:advisor-changed";

/** Longest dismissal reason the server accepts. */
export const MAX_DISMISS_REASON_CHARS = 500;

export type AdvisorAction = "dismiss" | "fixed" | "reopen";

/** The status in a `{ finding }`, `{ opportunity }` or `{ result }` answer, or undefined when it has none. */
function answeredStatus(body: unknown): AdvisorStatus | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const item = Object.entries(body).find(([name]) =>
    ["finding", "opportunity", "result"].includes(name),
  )?.[1] as unknown;
  if (typeof item !== "object" || item === null || !("status" in item)) return undefined;
  const { status } = item;
  return ADVISOR_STATUSES.find((known) => known === status);
}

/**
 * Dismiss a finding, mark it as fixed, or reopen it
 * (`POST /api/advisor/findings/:key/dismiss|fixed|reopen`). Dismiss and reopen
 * take the key of an opportunity or a result too.
 * `status` is what the finding became: a reopened one is `resolved` when its
 * check no longer reports it.
 */
export async function setFindingStatus(
  key: string,
  action: AdvisorAction,
  reason = "",
): Promise<{ ok: true; status?: AdvisorStatus } | { ok: false; error: string }> {
  try {
    const response = await fetch(`/api/advisor/findings/${encodeURIComponent(key)}/${action}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reason.trim() ? { reason: reason.trim() } : {}),
    });
    if (response.ok) window.dispatchEvent(new CustomEvent(ADVISOR_CHANGED_EVENT));
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) return { ok: true, status: answeredStatus(body) };
    const error =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : `HTTP ${response.status}`;
    return { ok: false, error };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}
