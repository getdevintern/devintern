/**
 * Agent PR Reconciler
 *
 * Keeps the `agent_prs` registry (worker-state.ts) truthful against GitHub.
 * The dashboard's "N agent PRs open" count reads this registry, so a PR
 * closed outside the worker (merged by a human or closed from the GitHub UI)
 * must leave the registry within one poll cycle.
 *
 * The review poller fetches every watched PR's state on each tick anyway, so
 * `applyAgentPrFetch` folds reconciliation into that fetch (no extra API
 * call). `reconcileOpenAgentPrs` is the batch form: one conditional GET per
 * watched PR — 304s are rate-limit-free, so the steady-state sync costs
 * nothing against GitHub's limits (App installs or PATs alike) — and it
 * shares its fetch results with the caller's per-PR poll loop via `fresh`.
 */

import { changedLinesFromPr } from "../code-host/change-diff";
import type {
  AgentPr,
  AgentPrCloseReason,
  AgentPrMergeDetails,
  WorkerState,
} from "../state/worker-state";

/**
 * The subset of a GitHub PR payload the poller and reconciler rely on.
 *
 * `state` is optional and `unknown` because it arrives from a remote API: a
 * payload can omit it, report `null`, or report a value this worker does not
 * know. `unknown` prevents callers assuming a string shape, but it cannot stop
 * them comparing the field directly — so **only `classifyAgentPrState` may
 * drive a closure decision**. Never write `pr.state !== "open"` to decide
 * whether to unwatch: that treats a missing/unusable value as "not open" and
 * would permanently stop polling a PR that is still alive. (The poller's
 * base-sync check may compare the raw field: there an unusable value only
 * means "do not sync this tick".)
 */
export interface PolledPr {
  state?: unknown;
  /**
   * GitHub reports merged PRs as `state: "closed"`; these two fields are what
   * distinguish a merge from a plain close. Untrusted like `state`.
   */
  merged?: unknown;
  /** ISO timestamp of the merge, `null` when not merged. */
  merged_at?: unknown;
  /** Line counts, only in single-PR payloads. Untrusted like `state`. */
  additions?: unknown;
  deletions?: unknown;
  /** GitHub's computed merge state; `"dirty"` means merge conflicts. */
  mergeable_state?: string;
  /** Work-in-progress PR (team-PR base sync skips drafts). */
  draft?: boolean;
  /**
   * GitHub's author/repo relationship (`OWNER`, `MEMBER`, `COLLABORATOR`,
   * `CONTRIBUTOR`, `NONE`, …); gates team-PR base sync.
   */
  author_association?: string;
  head?: { sha: string; ref?: string; repo?: { full_name: string } | null };
  base?: { sha: string; ref?: string; repo?: { default_branch?: unknown } | null };
}

/** GitHub PR states that prove a PR is no longer open. */
export type TerminalAgentPrState = "closed" | "merged";

/** Classification of a remote PR `state` value; `null` means unusable. */
export type AgentPrLifecycleState = "open" | TerminalAgentPrState | null;

const TERMINAL_AGENT_PR_STATES: ReadonlySet<string> = new Set<TerminalAgentPrState>([
  "closed",
  "merged",
]);

/**
 * Classify a remote PR `state`.
 *
 * Only an explicitly recognised value is actionable: `"closed"`/`"merged"`
 * are terminal, `"open"` is alive, and everything else — missing, `null`,
 * empty, non-string, or unknown — is unusable (`null`). Unusable state must
 * never close a registry row: that would permanently stop polling a PR that is
 * still open.
 *
 * This is the **only** classifier allowed to drive registry closure; comparing
 * {@link PolledPr.state} directly cannot distinguish "not open" from "missing".
 */
export function classifyAgentPrState(state: unknown): AgentPrLifecycleState {
  if (typeof state !== "string") return null;
  const normalized = state.trim().toLowerCase();
  if (normalized === "open") return "open";
  return TERMINAL_AGENT_PR_STATES.has(normalized) ? (normalized as TerminalAgentPrState) : null;
}

/**
 * Why a terminal PR closed, from its payload: `merged`, `closed` without
 * merging, or `undefined` when the payload cannot tell (GitHub's list payloads
 * omit `merged`, so only an explicit `merged: false` proves "not merged").
 */
export function closeReasonFromPr(
  lifecycle: TerminalAgentPrState,
  pr: Pick<PolledPr, "merged" | "merged_at">,
): AgentPrCloseReason | undefined {
  if (lifecycle === "merged") return "merged";
  if (pr.merged === true) return "merged";
  if (typeof pr.merged_at === "string" && pr.merged_at !== "") return "merged";
  if (pr.merged === false) return "closed";
  return undefined;
}

/**
 * The host-reported merge facts in a single-PR payload: GitHub's `merged_at`,
 * the base ref the PR targeted, whether that ref is the repo's default branch
 * (`base.repo.default_branch`), and the PR's size. Absent fields stay `undefined`.
 */
export function mergeDetailsFromPr(
  pr: Pick<PolledPr, "merged_at" | "base" | "additions" | "deletions">,
): AgentPrMergeDetails {
  const mergedAt = typeof pr.merged_at === "string" ? Date.parse(pr.merged_at) : Number.NaN;
  const ref = pr.base?.ref;
  const mergedInto = typeof ref === "string" && ref !== "" ? ref : undefined;
  const defaultBranch = pr.base?.repo?.default_branch;
  return {
    mergedAt: Number.isFinite(mergedAt) ? mergedAt : undefined,
    mergedInto,
    mergedIntoDefault:
      mergedInto !== undefined && typeof defaultBranch === "string" && defaultBranch !== ""
        ? mergedInto === defaultBranch
        : undefined,
    changedLines: changedLinesFromPr(pr),
  };
}

/** How a terminal PR closed, as {@link WorkerState.markAgentPrClosed} records it. */
export interface AgentPrClose {
  /** `undefined` when the payload cannot tell a merge from a plain close. */
  reason?: AgentPrCloseReason;
  /** Host-reported merge facts; only set for merges. */
  merge?: AgentPrMergeDetails;
}

/**
 * Decide whether a terminal change was merged, and when, from a normalized
 * CI-provider payload.
 *
 * GitHub's REST pulls payload never reports `state: "merged"`: a merged PR is
 * `state: "closed"` with `merged: true` and a `merged_at` timestamp. GitLab
 * (and normalized providers) report `"merged"` directly. Either signal counts;
 * a parseable host timestamp is recorded as the host merge time. Only an
 * explicit `merged: false` proves "closed without merging".
 *
 * @param state - Terminal lifecycle from {@link classifyAgentPrState}
 * @param payload - Host-reported merge flag and timestamp (untrusted), and the size when known
 */
export function resolveAgentPrMerge(
  state: TerminalAgentPrState,
  payload: { merged?: unknown; mergedAt?: unknown; changedLines?: number },
): AgentPrClose {
  const mergedAtMs =
    typeof payload.mergedAt === "string" && payload.mergedAt !== ""
      ? Date.parse(payload.mergedAt)
      : Number.NaN;
  const hasMergedAt = Number.isFinite(mergedAtMs);
  if (state === "merged" || payload.merged === true || hasMergedAt) {
    return {
      reason: "merged",
      merge: {
        ...(hasMergedAt ? { mergedAt: mergedAtMs } : {}),
        ...(payload.changedLines === undefined ? {} : { changedLines: payload.changedLines }),
      },
    };
  }
  return payload.merged === false ? { reason: "closed" } : {};
}

/** PRs already reported as having an unusable state (one warning per process). */
const warnedUnusableState = new Set<string>();

/**
 * Forget which PRs already warned about an unusable state.
 *
 * Exported for tests so this process-wide cache cannot make the suite depend
 * on execution order. Production callers never need it: entries are dropped
 * as soon as the PR is observed open or confirmed terminal.
 */
export function resetUnusableStateWarnings(): void {
  warnedUnusableState.clear();
}

/** Describe an unusable state value without echoing the surrounding payload. */
function describeUnusableState(state: unknown): string {
  if (state === undefined) return "missing";
  if (state === null) return "null";
  if (typeof state === "string") {
    return state === "" ? "empty string" : `unrecognised ${JSON.stringify(state.slice(0, 40))}`;
  }
  return `unexpected ${typeof state}`;
}

/** Warn at most once per PR per process about a state the worker cannot act on. */
function warnUnusableStateOnce(repo: string, prNumber: number, state: unknown): void {
  const key = agentPrKey(repo, prNumber);
  if (warnedUnusableState.has(key)) return;
  warnedUnusableState.add(key);
  console.warn(
    `⚠️  [agent-pr-reconciler] ${repo}#${prNumber} returned an unusable PR state ` +
      `(${describeUnusableState(state)}); keeping it watched and retrying next poll`,
  );
}

/**
 * Drop warning bookkeeping for PRs no longer in the open registry.
 *
 * Rows can also be closed by the CI watcher, which does not call
 * `applyAgentPrFetch`, so this keeps the cache bounded by currently watched
 * PRs and lets a later re-registration warn again.
 */
function pruneUnusableStateWarnings(openPrs: AgentPr[]): void {
  if (warnedUnusableState.size === 0) return;
  const openKeys = new Set(openPrs.map((pr) => agentPrKey(pr.repo, pr.prNumber)));
  for (const key of warnedUnusableState) {
    if (!openKeys.has(key)) warnedUnusableState.delete(key);
  }
}

/** Result of a conditional (ETag-cached) GitHub GET. */
export interface ConditionalResult<T> {
  data: T | null;
  etag?: string;
  notModified: boolean;
  /**
   * GitHub answered 404. This can mean either deletion or missing access for
   * this credential, so it cannot prove the PR should be unwatched.
   */
  gone?: boolean;
}

/** GitHub access the reconciler needs (satisfied by the review poller's client). */
export interface AgentPrReconcileGitHub {
  fetchPr(repo: string, prNumber: number, etag?: string): Promise<ConditionalResult<PolledPr>>;
}

/** One registry row closed by reconciliation. */
export interface AgentPrClosure {
  repo: string;
  prNumber: number;
  /** The PR's confirmed terminal GitHub state. */
  reason: TerminalAgentPrState;
}

export interface AgentPrReconcileSummary {
  /** Open registry rows examined (foreign repos excluded). */
  checked: number;
  /** Rows left open because GitHub could not be reached this pass. */
  failed: number;
  closed: AgentPrClosure[];
}

/** Cursor source holding the PR-state ETag shared by poller and reconciler. */
export function agentPrStateCursorSource(repo: string, prNumber: number): string {
  return `github:pr:${repo}#${prNumber}`;
}

/** Whether this worker manages `repo`; GitHub slugs ignore case, and no list allows all. */
export function isAllowedRepo(allowedRepos: string[] | undefined, repo: string): boolean {
  if (!allowedRepos || allowedRepos.length === 0) return true;
  return allowedRepos.some((allowed) => allowed.toLowerCase() === repo.toLowerCase());
}

/** Stable map key for a PR (same shape as the poller's in-memory cache). */
export function agentPrKey(repo: string, prNumber: number): string {
  return `${repo.toLowerCase()}#${prNumber}`;
}

/**
 * Apply one fetched PR state to the registry: persist the ETag cursor and
 * close the row only when GitHub explicitly reports a terminal state.
 *
 * Unusable state (missing, `null`, empty, or unrecognised) leaves the row open
 * so the next reconciliation tick retries; it must never be treated as
 * "not open". Its ETag is not persisted and any stored one is dropped: caching
 * it would make the next request conditional, and GitHub would answer 304
 * with no state to re-examine, leaving the PR watched but never processed.
 *
 * @returns The closure record, or `null` when the PR stays watched.
 */
export function applyAgentPrFetch(
  workerState: WorkerState,
  pr: { repo: string; prNumber: number },
  result: ConditionalResult<PolledPr>,
): AgentPrClosure | null {
  const data = result.data;
  if (!data) return null;

  const state = classifyAgentPrState(data.state);
  if (state === null) {
    warnUnusableStateOnce(pr.repo, pr.prNumber, data.state);
    // Re-fetch unconditionally next tick instead of replaying a 304 that
    // carries no state to confirm.
    workerState.clearCursor(agentPrStateCursorSource(pr.repo, pr.prNumber));
    return null;
  }

  if (!result.notModified && result.etag) {
    workerState.setCursor(agentPrStateCursorSource(pr.repo, pr.prNumber), "state", result.etag);
  }
  // The row is no longer in a state that can produce an unusable report, so
  // release the warning slot. This keeps the cache bounded by currently
  // anomalous PRs and lets a later re-registration warn again.
  warnedUnusableState.delete(agentPrKey(pr.repo, pr.prNumber));
  if (state === "open") return null;

  const reason = closeReasonFromPr(state, data);
  workerState.markAgentPrClosed(
    pr.repo,
    pr.prNumber,
    reason,
    reason === "merged" ? mergeDetailsFromPr(data) : undefined,
  );
  return { repo: pr.repo, prNumber: pr.prNumber, reason: reason === "merged" ? "merged" : state };
}

/**
 * Reconcile the open-PR registry with GitHub.
 *
 * Every watched row that belongs to an allowed repo is checked once; rows
 * whose PR is confirmed closed/merged are closed. Missing information,
 * including a 404 that may reflect access loss, leaves the row open.
 *
 * @param options.workerState - Registry store
 * @param options.github - GitHub client (the review poller's, so App auth applies)
 * @param options.watched - Open registry rows to verify
 * @param options.allowedRepos - Repos this worker manages; foreign rows are skipped
 * @param options.etagFor - Stored ETag per PR; defaults to the shared `github:pr:` cursor
 * @param options.fresh - Collect fetch results here (keyed by {@link agentPrKey})
 *                        so the caller can poll each PR without a second request
 */
export async function reconcileOpenAgentPrs(options: {
  workerState: WorkerState;
  github: AgentPrReconcileGitHub;
  watched: AgentPr[];
  allowedRepos?: string[];
  etagFor?: (repo: string, prNumber: number) => string | undefined;
  fresh?: Map<string, ConditionalResult<PolledPr>>;
}): Promise<AgentPrReconcileSummary> {
  const { workerState, github, watched, allowedRepos, fresh } = options;
  const etagFor =
    options.etagFor ??
    ((repo: string, prNumber: number) =>
      workerState.getCursor(agentPrStateCursorSource(repo, prNumber))?.etag);

  const summary: AgentPrReconcileSummary = { checked: 0, failed: 0, closed: [] };
  for (const pr of watched) {
    if (!isAllowedRepo(allowedRepos, pr.repo)) {
      continue;
    }
    summary.checked += 1;
    let result: ConditionalResult<PolledPr>;
    try {
      result = await github.fetchPr(pr.repo, pr.prNumber, etagFor(pr.repo, pr.prNumber));
    } catch {
      // Transient (network, rate limit): leave the row open and retry next
      // pass — reconciliation must never close a row on missing information.
      summary.failed += 1;
      continue;
    }
    const closure = applyAgentPrFetch(workerState, pr, result);
    if (closure) {
      summary.closed.push(closure);
      fresh?.delete(agentPrKey(pr.repo, pr.prNumber));
      continue;
    }
    if (result.gone) summary.failed += 1;
    if ((result.data || result.gone) && fresh) {
      fresh.set(agentPrKey(pr.repo, pr.prNumber), result);
    }
  }
  pruneUnusableStateWarnings(workerState.listOpenAgentPrs());
  return summary;
}

/**
 * Record whether closed agent PRs with no close reason were merged, from
 * GitHub. Rows closed before close reasons were recorded otherwise never count
 * as merged in stats. Meant to run once per worker start: a row GitHub cannot
 * answer for (network, 404) stays as it is until the next start.
 *
 * @param options.workerState - Registry store
 * @param options.github - GitHub client (the review poller's)
 * @param options.allowedRepos - Repos this worker manages; other rows are skipped
 * @param options.limit - Most PRs to fetch in one pass
 * @returns How many rows gained a close reason
 */
export async function backfillAgentPrCloseReasons(options: {
  workerState: WorkerState;
  github: AgentPrReconcileGitHub;
  allowedRepos?: string[];
  limit?: number;
}): Promise<number> {
  const { workerState, github, allowedRepos } = options;
  const rows = workerState
    .listAgentPrsMissingCloseReason()
    .filter((pr) => isAllowedRepo(allowedRepos, pr.repo))
    .slice(0, options.limit ?? 200);
  let recorded = 0;
  for (const pr of rows) {
    let data: PolledPr | null;
    try {
      data = (await github.fetchPr(pr.repo, pr.prNumber)).data;
    } catch {
      continue;
    }
    const state = data ? classifyAgentPrState(data.state) : null;
    if (!data || state === null || state === "open") continue;
    const reason = closeReasonFromPr(state, data);
    if (!reason) continue;
    const merge = reason === "merged" ? mergeDetailsFromPr(data) : undefined;
    if (workerState.recordAgentPrCloseReason(pr.repo, pr.prNumber, reason, merge)) recorded += 1;
  }
  return recorded;
}
