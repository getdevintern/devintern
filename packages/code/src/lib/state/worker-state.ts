/**
 * Worker State Store
 *
 * Durable state for the worker daemon, kept in the same SQLite database as
 * the webhook queue (the workspace `queue.db`):
 *
 * - `cursors` — per-source high-water marks for polling ("changed since"
 *   values and HTTP ETags). On startup the worker resumes from these, never
 *   from "now", so a reboot cannot drop events.
 * - `agent_prs` — PRs created by the pipeline. Review polling watches these
 *   automatically (the agent's own PRs need no @mention to trigger).
 * - `addressed_comments` — PR feedback comments this worker has already
 *   addressed. The dedupe gate for review runs is local: GitHub reactions are
 *   visual feedback for humans only.
 * - `actioned_tasks` — tickets that already produced a PR, keyed by tracker
 *   source. The acquirer uses this to keep an actioned ticket out of the sweep
 *   even when it still matches the query, until its signal changes again.
 */

import { Database } from "bun:sqlite";
import { parseChangeRequestUrl } from "../code-host/index";
import type { ChangeRequestIdentity } from "../code-host/index";
import { configureSqliteConnection } from "./sqlite";
import { buildTicketUrl } from "../task/ticket-url";
import { prepareQueueDbDirectory, resolveQueueDbPath } from "./webhook-queue";
import { notifyPrOpened } from "../notifications/event-rules";
import { isPrRef } from "./pr-ref";
import { parseRunId, RUN_ID_ENV } from "./run-outputs";
import { abandonDeferredPrRuns, abandonDeferredRunsOnClosedPrs } from "./deferred-pr-runs";
import { parseRowObject, requireNumber, requireString } from "./row-parse";
import { readCiFixState, writeCiFixState } from "./ci-fix-state";
import type { CiFixState } from "./ci-fix-state";
import { parseActionedTaskRow } from "./actioned-task-row";
import type { ActionedTask } from "./actioned-task-row";
import { settleClosedAgentPr } from "./agent-pr-close-effects";
import {
  AGENT_PR_CLOSE_ASSIGNMENTS,
  agentPrCloseParams,
  mergeDetailParams,
  parseAgentPrRows,
} from "./agent-pr-row";
import type { AgentPr, AgentPrCloseReason, AgentPrMergeDetails } from "./agent-pr-row";
import {
  listAgentPrStatsRows,
  listMergedAgentPrMerges,
  listMergedPrUrls,
  listRepositoryPrs,
} from "./agent-pr-stats";
import type {
  AgentPrStatsRow,
  MergedAgentPr,
  RepositoryIdentity,
  RepositoryPrs,
} from "./agent-pr-stats";
import { parseCursorRow, perChangeCursorSources } from "./poll-cursors";
import type { Cursor } from "./poll-cursors";
import { initWorkerStateSchema, readColumnNames } from "./worker-state-schema";

export type {
  AgentPr,
  AgentPrCloseReason,
  AgentPrMergeDetails,
  AgentPrState,
} from "./agent-pr-row";
export type { ActionedTask } from "./actioned-task-row";
export type { Cursor } from "./poll-cursors";
export { perChangeCursorSources } from "./poll-cursors";

/** `worker_meta` key holding the epoch ms of the last executed task drain. */
export const TASK_POLL_LAST_DRAIN_KEY = "task-poll:last-drain-at";

/**
 * `review` = inline review comment, `conversation` = PR issue comment,
 * `review_body` = a review's own body (addressed when the review @mentioned
 * the bot).
 */
export type AddressedCommentType = "review" | "conversation" | "review_body";

/**
 * Parse an `owner/repo` slug and PR number from a GitHub PR URL.
 *
 * @param url - e.g. `https://github.com/acme/widgets/pull/142`
 * @returns Parsed parts, or `null` for non-GitHub or malformed URLs
 */
export function parseGitHubPrUrl(url: string): { repo: string; prNumber: number } | null {
  const match = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  return { repo: match[1], prNumber: parseInt(match[2], 10) };
}

/**
 * SQLite-backed store for worker cursors and the agent PR registry.
 */
export class WorkerState {
  private db: Database;

  /**
   * Open (or create) the worker state tables in the queue database.
   *
   * @param dbPath - Database path (defaults to the shared queue DB)
   * @param options - `readonly` opens the DB without creating dirs/tables
   *                  (dashboard reads alongside a live worker; throws when
   *                  the file does not exist)
   */
  constructor(dbPath: string = resolveQueueDbPath(), options: { readonly?: boolean } = {}) {
    if (options.readonly) {
      this.db = new Database(dbPath, { readonly: true });
      configureSqliteConnection(this.db, { readonly: true });
      return;
    }

    prepareQueueDbDirectory(dbPath);

    this.db = new Database(dbPath);
    configureSqliteConnection(this.db);
    initWorkerStateSchema(this.db);
  }

  /**
   * Read the persisted cursor for a polling source.
   *
   * Loop-facing read, deliberately tolerant: a malformed `cursors` row is
   * logged and treated as no cursor (`null`) instead of throwing, so one
   * corrupted row cannot abort a recurring poll tick repeatedly. Returning
   * `null` forces a full re-fetch, which self-heals by overwriting the row on
   * the next successful {@link setCursor}. `listCursors` stays fail-fast as a
   * diagnostic view.
   *
   * @param source - Source key (e.g. `jira`, `github:reviews:owner/repo#42`)
   */
  getCursor(source: string): Cursor | null {
    const row = this.db
      .query(`SELECT source, cursor_value, etag, updated_at FROM cursors WHERE source = ?`)
      .get(source);

    if (!row) {
      return null;
    }
    try {
      return parseCursorRow(row);
    } catch (error) {
      console.warn(
        `⚠️  [WorkerState] ignoring malformed cursor for "${source}": ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Persist (upsert) the cursor for a polling source.
   *
   * @param source - Source key
   * @param cursorValue - High-water mark (timestamp, action id, sync token, ...)
   * @param etag - Optional HTTP ETag for conditional requests
   */
  setCursor(source: string, cursorValue: string, etag?: string): void {
    this.db.run(
      `INSERT INTO cursors (source, cursor_value, etag, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(source) DO UPDATE SET
         cursor_value = excluded.cursor_value,
         etag = excluded.etag,
         updated_at = excluded.updated_at`,
      [source, cursorValue, etag ?? null, Date.now()],
    );
  }

  /** Remove a source's cursor (e.g. an expired Asana sync token). */
  clearCursor(source: string): void {
    this.db.run(`DELETE FROM cursors WHERE source = ?`, [source]);
  }

  /**
   * Drop the per-change ETag/state poll cursors of one change request
   * (see {@link perChangeCursorSources}). High-water-mark cursors such as
   * `github:prcomments:*` are left alone.
   *
   * @returns Number of cursor rows deleted
   */
  clearChangeRequestCursors(change: {
    provider: string;
    instanceUrl: string;
    projectPath: string;
    number: number;
  }): number {
    return this.deleteCursorSources(perChangeCursorSources(change));
  }

  /**
   * Drop a GitHub PR's per-PR poll cursors (`github:pr|reviews|cipr|ciactions|cistatus`).
   *
   * @returns Number of cursor rows deleted
   */
  clearPrCursors(repo: string, prNumber: number): number {
    return this.clearChangeRequestCursors({
      provider: "github",
      instanceUrl: "https://github.com",
      projectPath: repo,
      number: prNumber,
    });
  }

  /**
   * Startup sweep: delete per-change poll cursors left behind by change
   * requests whose `agent_prs` row is already `closed` (databases written
   * before cursors were pruned on close). Idempotent. Cursors of open rows
   * and of changes with no registry row are never touched.
   *
   * @returns Number of cursor rows deleted
   */
  pruneClosedChangeRequestCursors(): number {
    const rows = this.db
      .query(`SELECT provider, instance_url, project_path, change_number, state FROM agent_prs`)
      .all();
    const closed = new Set<string>();
    const open = new Set<string>();
    for (const row of rows) {
      let sources: string[];
      let state: unknown;
      try {
        const record = parseRowObject(row, "agent_prs cursor sweep row");
        state = record.state;
        sources = perChangeCursorSources({
          provider: requireString(record, "provider", "agent_prs cursor sweep row"),
          instanceUrl: requireString(record, "instance_url", "agent_prs cursor sweep row"),
          projectPath: requireString(record, "project_path", "agent_prs cursor sweep row"),
          number: requireNumber(record, "change_number", "agent_prs cursor sweep row"),
        });
      } catch {
        continue;
      }
      for (const source of sources) (state === "closed" ? closed : open).add(source);
    }
    // Never drop a key an open row still uses, whatever the other rows say.
    return this.deleteCursorSources([...closed].filter((source) => !open.has(source)));
  }

  private deleteCursorSources(sources: string[]): number {
    let deleted = 0;
    // Chunk to stay well under SQLite's bound-parameter limit.
    for (let i = 0; i < sources.length; i += 500) {
      const chunk = sources.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      deleted += this.db.run(
        `DELETE FROM cursors WHERE source IN (${placeholders})`,
        chunk,
      ).changes;
    }
    return deleted;
  }

  /**
   * List all persisted polling cursors (dashboard freshness view).
   *
   * Fail-fast: a malformed row throws {@link RowParseError} so a corruption is
   * surfaced rather than silently hidden. This is a dashboard-only diagnostic
   * read, not a recurring loop read; `getCursor` is the tolerant counterpart.
   */
  listCursors(): Cursor[] {
    const rows = this.db
      .query(`SELECT source, cursor_value, etag, updated_at FROM cursors ORDER BY source ASC`)
      .all();
    return rows.map((row) => parseCursorRow(row));
  }

  /**
   * Count agent PRs by state (dashboard header view).
   *
   * Aggregate/diagnostic read, deliberately tolerant (mirrors
   * `WebhookQueue.getStats`): a row whose `state` is not a recognized string
   * (e.g. a corrupted BLOB) is skipped instead of throwing, so one bad row
   * cannot make `DashboardApi.read`'s catch-all zero out every healthy count.
   */
  countAgentPrs(): { open: number; closed: number } {
    const rows = this.db
      .query(`SELECT state, COUNT(*) AS count FROM agent_prs GROUP BY state`)
      .all();
    const result = { open: 0, closed: 0 };
    for (const row of rows) {
      const record = parseRowObject(row, "agent_prs count row");
      const state = record.state;
      if (typeof state !== "string") continue;
      if (state !== "open" && state !== "closed") continue;
      const count = requireNumber(record, "count", "agent_prs count row");
      result[state] = count;
    }
    return result;
  }

  /**
   * Register a PR created by the pipeline (upsert; reopening resets state).
   *
   * @param pr - Repo slug, PR number, and optional branch/task metadata
   *             including the ticket URL derived from the tracker active at
   *             creation time
   */
  recordAgentPr(pr: {
    repo: string;
    prNumber: number;
    branch?: string;
    taskKey?: string;
    ticketUrl?: string;
  }): void {
    this.recordAgentChangeRequest(
      {
        provider: "github",
        instanceUrl: "https://github.com",
        projectPath: pr.repo,
        number: pr.prNumber,
        webUrl: `https://github.com/${pr.repo}/pull/${pr.prNumber}`,
      },
      pr,
    );
  }

  /** Register a provider-neutral pull or merge request. */
  recordAgentChangeRequest(
    change: ChangeRequestIdentity,
    metadata: {
      branch?: string;
      taskKey?: string;
      ticketUrl?: string;
      /** Lines the PR adds plus removes; an earlier recorded size is kept when unknown. */
      changedLines?: number;
    } = {},
  ): void {
    const now = Date.now();
    const prior = this.db
      .query(
        `SELECT state FROM agent_prs
         WHERE provider = ? AND instance_url = ? AND project_path = ? AND change_number = ?`,
      )
      .get(change.provider, change.instanceUrl, change.projectPath, change.number) as {
      state: string;
    } | null;
    this.db.run(
      `INSERT INTO agent_prs (
         provider, instance_url, project_id, project_path, change_number, web_url,
         repo, pr_number, branch, task_key, ticket_url, changed_lines, state,
         created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
       ON CONFLICT(provider, instance_url, project_path, change_number) DO UPDATE SET
         project_id = excluded.project_id,
         web_url = excluded.web_url,
         repo = excluded.repo,
         pr_number = excluded.pr_number,
         branch = excluded.branch,
         task_key = excluded.task_key,
         ticket_url = excluded.ticket_url,
         changed_lines = COALESCE(excluded.changed_lines, changed_lines),
         state = 'open',
         close_reason = NULL,
         merged_at = NULL,
         host_merged_at = NULL,
         merged_into = NULL,
         merged_into_default = NULL,
         updated_at = excluded.updated_at`,
      [
        change.provider,
        change.instanceUrl,
        change.projectId ?? null,
        change.projectPath,
        change.number,
        change.webUrl,
        change.projectPath,
        change.number,
        metadata.branch ?? null,
        metadata.taskKey ?? null,
        metadata.ticketUrl ?? null,
        metadata.changedLines ?? null,
        now,
        now,
      ],
    );
    // Re-registering an open PR is not news; a new or reopened one is.
    if (!prior || prior.state === "closed") {
      notifyPrOpened(this.db, {
        repo: change.projectPath,
        number: change.number,
        url: change.webUrl,
        ...(metadata.taskKey ? { taskKey: metadata.taskKey } : {}),
        ...(parseRunId(process.env[RUN_ID_ENV]) !== undefined
          ? { runId: parseRunId(process.env[RUN_ID_ENV]) }
          : {}),
      });
    }
  }

  /**
   * Whether `branch` is the source branch of any agent PR recorded for this
   * GitHub repo (open or closed). A PR targeting such a branch is stacked on
   * another agent PR, which the auto-merge watcher must never merge.
   */
  isAgentPrBranch(repo: string, branch: string): boolean {
    return (
      this.db
        .query(`SELECT 1 FROM agent_prs WHERE lower(repo) = lower(?) AND branch = ? LIMIT 1`)
        .get(repo, branch) !== null
    );
  }

  /**
   * List agent-created PRs that are still open (the review-polling watch list).
   *
   * Loop-facing read, deliberately per-row tolerant (see
   * `parseAgentPrRows`): one corrupted row is skipped rather than aborting
   * the recurring review/CI poll tick it feeds.
   *
   * @param repo - Optional repo slug filter
   */
  listOpenAgentPrs(repo?: string): AgentPr[] {
    // `SELECT *` (like the run store's reads) so a readonly dashboard can
    // still list PRs from a database that predates the ticket_url column.
    const hasProvider = readColumnNames(this.db, "agent_prs").includes("provider");
    const providerFilter = hasProvider ? " AND provider = 'github'" : "";
    const rows = repo
      ? this.db
          .query(
            `SELECT * FROM agent_prs
               WHERE state = 'open'${providerFilter} AND repo = ? ORDER BY created_at ASC`,
          )
          .all(repo)
      : this.db
          .query(
            `SELECT * FROM agent_prs
               WHERE state = 'open'${providerFilter} ORDER BY created_at ASC`,
          )
          .all();

    return parseAgentPrRows(rows);
  }

  /**
   * List every open provider change request for dashboard and diagnostics.
   *
   * Loop-facing read, deliberately per-row tolerant: one corrupted row is
   * skipped rather than aborting the recurring GitLab review poll it feeds.
   */
  listOpenAgentChangeRequests(): AgentPr[] {
    const rows = this.db
      .query(`SELECT * FROM agent_prs WHERE state = 'open' ORDER BY created_at ASC`)
      .all();
    return parseAgentPrRows(rows);
  }

  /** The change request registered under a web URL, in any state, or undefined. */
  findAgentChangeRequestByUrl(webUrl: string): AgentPr | undefined {
    const rows = this.db
      .query(`SELECT * FROM agent_prs WHERE web_url = ? ORDER BY updated_at DESC`)
      .all(webUrl);
    return parseAgentPrRows(rows)[0];
  }

  /**
   * The change request with this identity, in any state, or undefined. Without
   * an `instance` the most recently updated match wins.
   */
  findAgentChangeRequest(wanted: {
    provider: string;
    repo: string;
    number: number;
    instance: string | null;
  }): AgentPr | undefined {
    const rows = this.db
      .query(
        `SELECT * FROM agent_prs WHERE provider = ? AND change_number = ? ORDER BY updated_at DESC`,
      )
      .all(wanted.provider, wanted.number);
    const repo = wanted.repo.toLowerCase();
    return parseAgentPrRows(rows).find(
      (pr) =>
        pr.projectPath.toLowerCase() === repo &&
        (wanted.instance === null || pr.instanceUrl === wanted.instance),
    );
  }

  /**
   * List agent-created change requests the worker saw merged, most recently
   * merged first (dashboard history view). A readonly database that predates
   * the `merged_at` column has no recorded merges and returns an empty list.
   *
   * @param limit - Maximum rows returned
   */
  listMergedAgentChangeRequests(limit: number): AgentPr[] {
    const columns = readColumnNames(this.db, "agent_prs");
    if (!columns.includes("merged_at")) return [];
    // Host merge time orders merges correctly; fall back to the worker's clock.
    const mergedAt = columns.includes("host_merged_at")
      ? "COALESCE(host_merged_at, merged_at)"
      : "merged_at";
    const rows = this.db
      .query(
        `SELECT * FROM agent_prs
         WHERE state = 'closed' AND merged_at IS NOT NULL
         ORDER BY ${mergedAt} DESC LIMIT ?`,
      )
      .all(limit);
    return parseAgentPrRows(rows);
  }

  /**
   * Merged agent-created change requests (repository, number, merge time), for
   * the stats window, weekly series, and shipped metric. Uses the host-reported merge time when recorded and the
   * worker's first-seen time otherwise (the same `mergedAt` the merged list
   * exposes). A `null` marks a PR known merged before merge times were
   * recorded, so callers can count it only in all-time results.
   *
   * A readonly database that predates the `merged_at` column has no recorded
   * merge times and returns an empty list.
   */
  listMergedAgentPrMerges(): MergedAgentPr[] {
    return listMergedAgentPrMerges(this.db);
  }

  /** Agent PRs opened at or after `since`, for the outcomes by implementation model. */
  listAgentPrStatsRows(since: number): AgentPrStatsRow[] {
    return listAgentPrStatsRows(this.db, since);
  }

  /** One repository's agent PRs merged or closed in a period, and those open now. */
  listRepositoryPrs(
    repository: RepositoryIdentity,
    inPeriod: (time: number) => boolean,
  ): RepositoryPrs {
    return listRepositoryPrs(this.db, repository, inPeriod);
  }

  /** Which of these agent PRs merged, by web URL. */
  listMergedPrUrls(urls: readonly string[]): Set<string> {
    return listMergedPrUrls(this.db, urls);
  }

  /**
   * Closed GitHub agent PRs with no recorded close reason: closed before
   * reasons were recorded, so stats cannot tell a merge from a plain close.
   */
  listAgentPrsMissingCloseReason(): { repo: string; prNumber: number }[] {
    if (!readColumnNames(this.db, "agent_prs").includes("close_reason")) return [];
    const rows = this.db
      .query(
        `SELECT repo, pr_number FROM agent_prs
         WHERE provider = 'github' AND state = 'closed' AND close_reason IS NULL`,
      )
      .all() as { repo: unknown; pr_number: unknown }[];
    return rows.flatMap((row) =>
      isPrRef(row) ? [{ repo: row.repo, prNumber: row.pr_number }] : [],
    );
  }

  /**
   * Fill in how an already-closed agent PR closed (see
   * {@link listAgentPrsMissingCloseReason}). Unlike {@link markAgentPrClosed}
   * it has no close side effects, and a merge without a worker-seen time takes
   * the host's merge time rather than now. `updated_at` stays, because it says
   * when the row closed.
   *
   * @returns Whether a row was updated
   */
  recordAgentPrCloseReason(
    repo: string,
    prNumber: number,
    reason: AgentPrCloseReason,
    merge: AgentPrMergeDetails = {},
  ): boolean {
    const [hostMergedAt, mergedInto, mergedIntoDefault, changedLines] = mergeDetailParams(merge);
    return (
      this.db.run(
        `UPDATE agent_prs SET close_reason = ?,
           merged_at = CASE WHEN ? = 'merged' THEN COALESCE(merged_at, ?) ELSE merged_at END,
           host_merged_at = COALESCE(?, host_merged_at),
           merged_into = COALESCE(?, merged_into),
           merged_into_default = COALESCE(?, merged_into_default),
           changed_lines = COALESCE(?, changed_lines)
         WHERE provider = 'github' AND repo = ? AND pr_number = ?
           AND state = 'closed' AND close_reason IS NULL`,
        [
          reason,
          reason,
          hostMergedAt,
          hostMergedAt,
          mergedInto,
          mergedIntoDefault,
          changedLines,
          repo,
          prNumber,
        ],
      ).changes > 0
    );
  }

  /**
   * Repository and number of every agent-created change request, open or
   * closed, so stats can tell a teammate's PR from the agent's own.
   */
  listAgentChangeRequestRefs(): { repo: string; prNumber: number }[] {
    const rows = this.db.query(`SELECT repo, pr_number FROM agent_prs`).all() as {
      repo: unknown;
      pr_number: unknown;
    }[];
    return rows.flatMap((row) =>
      isPrRef(row) ? [{ repo: row.repo, prNumber: row.pr_number }] : [],
    );
  }

  /**
   * Close every open agent PR whose repo is not managed by this worker,
   * e.g. rows left over from a repo rename/transfer or from an older
   * checkout sharing the same queue database. Returns what was closed so
   * the caller can log it.
   *
   * @param allowedRepos - Repo slugs (`owner/repo`) this worker manages
   */
  closeForeignAgentPrs(allowedRepos: Iterable<string>): Array<{ repo: string; prNumber: number }> {
    const allowed = [...allowedRepos].map((repo) => repo.toLowerCase());
    if (allowed.length === 0) {
      return [];
    }
    const placeholders = allowed.map(() => "?").join(", ");
    const foreign = this.db
      .query(
        `SELECT repo, pr_number FROM agent_prs
         WHERE state = 'open' AND provider = 'github' AND lower(repo) NOT IN (${placeholders})`,
      )
      .all(...allowed)
      .map((row) => {
        const record = parseRowObject(row, "agent_prs foreign row");
        return {
          repo: requireString(record, "repo", "agent_prs foreign row"),
          prNumber: requireNumber(record, "pr_number", "agent_prs foreign row"),
        };
      });
    if (foreign.length === 0) {
      return [];
    }
    this.db.run(
      `UPDATE agent_prs SET state = 'closed', updated_at = ?
       WHERE state = 'open' AND provider = 'github' AND lower(repo) NOT IN (${placeholders})`,
      [Date.now(), ...allowed],
    );
    // A closed PR resolves the escalations about it, same as markAgentPrClosed.
    for (const pr of foreign) {
      settleClosedAgentPr(
        this.db,
        "SELECT web_url, close_reason FROM agent_prs WHERE provider = 'github' AND repo = ? AND pr_number = ?",
        [pr.repo, pr.prNumber],
        `https://github.com/${pr.repo}/pull/${pr.prNumber}`,
      );
    }
    return foreign;
  }

  /**
   * Mark an agent PR as closed/merged so review polling stops watching it,
   * and drop its per-PR ETag/state poll cursors ({@link clearPrCursors}).
   *
   * @param repo - Repo slug
   * @param prNumber - PR number
   * @param reason - Whether it merged; omit when the caller cannot tell (an
   *   earlier recorded reason is kept)
   * @param merge - What the code host reported about the merge, when the
   *   caller saw the PR payload (earlier recorded values are kept otherwise)
   */
  markAgentPrClosed(
    repo: string,
    prNumber: number,
    reason?: AgentPrCloseReason,
    merge: AgentPrMergeDetails = {},
  ): void {
    const closed = this.db.transaction(() => {
      const { changes } = this.db.run(
        `UPDATE agent_prs SET ${AGENT_PR_CLOSE_ASSIGNMENTS}
         WHERE provider = 'github' AND repo = ? AND pr_number = ?`,
        [...agentPrCloseParams(reason, merge), repo, prNumber],
      );
      // No registry row: the cursors may belong to another subsystem.
      if (changes > 0) this.clearPrCursors(repo, prNumber);
      return changes > 0;
    })();
    if (closed) {
      settleClosedAgentPr(
        this.db,
        "SELECT web_url, close_reason FROM agent_prs WHERE provider = 'github' AND repo = ? AND pr_number = ?",
        [repo, prNumber],
        `https://github.com/${repo}/pull/${prNumber}`,
      );
    }
  }

  /**
   * Settle a PR's deferred CI-fix runs once its CI is green: there is nothing
   * left for them to fix, and a new failure starts a fresh run.
   *
   * @param repo - Repo slug the runs were recorded with
   * @param prNumber - PR number
   * @returns Ids of the runs settled
   */
  settleDeferredCiFixRuns(repo: string, prNumber: number): number[] {
    return abandonDeferredPrRuns(
      this.db,
      { repo, prNumber },
      "superseded: CI passed before this deferred CI fix retried",
      ["ci_fix"],
    );
  }

  /**
   * Settle deferred PR-driven runs (no task key) whose PR the registry already
   * records as closed: no close event will settle them any more, so they would
   * keep showing as "waiting to retry". Run once at worker startup.
   *
   * @returns Ids of the runs settled
   */
  settleDeferredRunsOnClosedPrs(): number[] {
    return abandonDeferredRunsOnClosedPrs(this.db);
  }

  /**
   * Mark one provider-neutral registered change request closed and drop its
   * per-change poll cursors ({@link clearChangeRequestCursors}).
   *
   * @param reason - Whether it merged; omit when unknown (see {@link markAgentPrClosed})
   * @param merge - What the code host reported about the merge, when known
   */
  markAgentChangeRequestClosed(
    identity: ChangeRequestIdentity,
    reason?: AgentPrCloseReason,
    merge: AgentPrMergeDetails = {},
  ): void {
    const closed = this.db.transaction(() => {
      if (this.closeChangeRequestRow(identity, reason, merge) > 0) {
        this.clearChangeRequestCursors(identity);
        return true;
      }
      return false;
    })();
    if (closed) {
      settleClosedAgentPr(
        this.db,
        `SELECT web_url, close_reason FROM agent_prs WHERE provider = ? AND instance_url = ?
         AND project_path = ? AND change_number = ?`,
        [identity.provider, identity.instanceUrl, identity.projectPath, identity.number],
        identity.webUrl,
      );
    }
  }

  private closeChangeRequestRow(
    identity: ChangeRequestIdentity,
    reason: AgentPrCloseReason | undefined,
    merge: AgentPrMergeDetails,
  ): number {
    return this.db.run(
      `UPDATE agent_prs SET ${AGENT_PR_CLOSE_ASSIGNMENTS}
       WHERE provider = ? AND instance_url = ?
         AND COALESCE(project_id, '') = COALESCE(?, '')
         AND project_path = ? AND change_number = ?`,
      [
        ...agentPrCloseParams(reason, merge),
        identity.provider,
        identity.instanceUrl,
        identity.projectId ?? null,
        identity.projectPath,
        identity.number,
      ],
    ).changes;
  }

  /** Read CI autofix retry state; throws on a malformed row (see {@link readCiFixState}). */
  getCiFixState(repo: string, prNumber: number): CiFixState {
    return readCiFixState(this.db, repo, prNumber);
  }

  /** Persist CI autofix retry state. */
  setCiFixState(repo: string, prNumber: number, state: CiFixState): void {
    writeCiFixState(this.db, repo, prNumber, state);
  }

  /**
   * Read the locally-recorded actioned state for a ticket.
   *
   * Fail-fast: a malformed row throws {@link RowParseError}. Unlike the other
   * loop-facing reads this has no safe blind default — treating a corrupt
   * marker as "not actioned" would re-run the ticket and risk a duplicate PR —
   * so the single caller (`createTaskActionedGate`) guards the call and fails
   * safe by skipping the ticket.
   *
   * @param source - Tracker source key (matches the poll cursor source)
   * @param taskKey - Tracker task key
   * @returns The record, or `null` when the ticket was never actioned here
   */
  getTaskActioned(source: string, taskKey: string): ActionedTask | null {
    const row = this.db
      .query(
        `SELECT task_key, signal, verified, updated_stamp, pending, fallback_snapshot,
                transitioned, transition_status, actioned_at
         FROM actioned_tasks WHERE source = ? AND task_key = ?`,
      )
      .get(source, taskKey);
    return row ? parseActionedTaskRow(row) : null;
  }

  /**
   * Record (or refresh) a ticket as actioned after its PR was created.
   *
   * @param source - Tracker source key
   * @param taskKey - Tracker task key
   * @param signal - Digest of the ticket's human-editable fields
   * @param verified - False when the signal came from a fallback snapshot
   *                   instead of a successful tracker read
   * @param updatedStamp - The ticket's tracker `updated` value at recording
   *                       time, persisted so the gate can skip re-reads
   */
  markTaskActioned(
    source: string,
    taskKey: string,
    signal: string,
    verified = true,
    updatedStamp?: string,
    options: {
      pending?: boolean;
      fallbackSnapshot?: string;
      transitioned?: boolean;
      transitionStatus?: string;
    } = {},
  ): void {
    this.db.run(
      `INSERT INTO actioned_tasks (source, task_key, signal, verified, updated_stamp,
                                  pending, fallback_snapshot, transitioned, transition_status, actioned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, task_key) DO UPDATE SET
         signal = excluded.signal,
         verified = excluded.verified,
         updated_stamp = excluded.updated_stamp,
         pending = excluded.pending,
         fallback_snapshot = excluded.fallback_snapshot,
         transitioned = excluded.transitioned,
         transition_status = excluded.transition_status,
         actioned_at = excluded.actioned_at`,
      [
        source,
        taskKey,
        signal,
        verified ? 1 : 0,
        updatedStamp?.trim() || null,
        options.pending ? 1 : 0,
        options.fallbackSnapshot ?? null,
        options.transitioned ? 1 : 0,
        options.transitionStatus ?? null,
        Date.now(),
      ],
    );
  }

  /**
   * Forget a ticket's actioned state so a genuine change can be re-implemented.
   *
   * @param source - Tracker source key
   * @param taskKey - Tracker task key
   */
  clearTaskActioned(source: string, taskKey: string): void {
    this.db.run(`DELETE FROM actioned_tasks WHERE source = ? AND task_key = ?`, [source, taskKey]);
  }

  /**
   * Read one metadata value (e.g. the last task-drain timestamp used by
   * working-window catch-up). Returns null when never written.
   *
   * Fail-fast: a malformed `worker_meta` row throws {@link RowParseError}. Its
   * recurring callers guard the read (`readLastDrainAt` catches,
   * `loadPendingRescans` wraps it in `scheduleGuard`), so a corrupt value
   * degrades to "unset" there instead of stalling the poll tick.
   */
  getMeta(key: string): string | null {
    const row = this.db.query(`SELECT value FROM worker_meta WHERE key = ?`).get(key);
    if (!row) {
      return null;
    }
    return requireString(parseRowObject(row, "worker_meta row"), "value", "worker_meta row");
  }

  /** Upsert one metadata value. */
  setMeta(key: string, value: string): void {
    this.db.run(
      `INSERT INTO worker_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, Date.now()],
    );
  }

  /** Delete one metadata value; a missing key is a no-op. */
  deleteMeta(key: string): void {
    this.db.run(`DELETE FROM worker_meta WHERE key = ?`, [key]);
  }

  /**
   * Whether a PR feedback comment was already addressed by this worker.
   * This is the dedupe gate for review runs — GitHub reactions carry no
   * gating meaning.
   *
   * @param repo - Repo slug (`owner/repo`)
   * @param commentType - `review` (inline) or `conversation` (issue comment)
   * @param commentId - GitHub comment id
   */
  isCommentAddressed(repo: string, commentType: AddressedCommentType, commentId: number): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM addressed_comments WHERE repo = ? AND comment_type = ? AND comment_id = ?`,
        )
        .get(repo, commentType, commentId) !== null
    );
  }

  /**
   * Record a single PR feedback comment as addressed (idempotent).
   *
   * @param repo - Repo slug (`owner/repo`)
   * @param commentType - `review` (inline) or `conversation` (issue comment)
   * @param commentId - GitHub comment id
   */
  markCommentAddressed(repo: string, commentType: AddressedCommentType, commentId: number): void {
    this.db.run(
      `INSERT OR IGNORE INTO addressed_comments (repo, comment_type, comment_id, addressed_at)
       VALUES (?, ?, ?, ?)`,
      [repo, commentType, commentId, Date.now()],
    );
  }

  /**
   * Record PR feedback comments as addressed (idempotent, single transaction).
   *
   * @param repo - Repo slug (`owner/repo`)
   * @param commentType - `review` (inline) or `conversation` (issue comment)
   * @param commentIds - GitHub comment ids
   */
  markCommentsAddressed(
    repo: string,
    commentType: AddressedCommentType,
    commentIds: number[],
  ): void {
    if (commentIds.length === 0) return;
    const now = Date.now();
    this.db.transaction(() => {
      for (const commentId of commentIds) {
        this.db.run(
          `INSERT OR IGNORE INTO addressed_comments (repo, comment_type, comment_id, addressed_at)
           VALUES (?, ?, ?, ?)`,
          [repo, commentType, commentId, now],
        );
      }
    })();
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close();
  }
}

/**
 * Best-effort registration of a freshly created PR in the agent PR registry.
 * Never throws — a bookkeeping failure must not fail the run that just
 * successfully created a PR.
 *
 * The ticket URL is derived here, in the worker/CLI process that has the
 * project's tracker configuration loaded, and frozen in the registry so the
 * dashboard never has to re-derive it from its own (possibly unrelated)
 * environment.
 *
 * @param prUrl - PR URL returned by the PR client
 * @param branch - Source branch of the PR
 * @param taskKey - Task tracker key the PR implements
 * @param identity - Provider identity returned directly by the creation client
 * @param changedLines - Lines the PR adds plus removes, when known
 */
export function recordAgentPrFromUrl(
  prUrl: string,
  branch?: string,
  taskKey?: string,
  identity?: ChangeRequestIdentity,
  changedLines?: number,
): void {
  try {
    const parsed =
      identity ??
      parseChangeRequestUrl(prUrl, {
        gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL,
      });
    if (!parsed) {
      return;
    }
    const ticketUrl = buildTicketUrl(process.env.TASK_TRACKER, taskKey);
    const state = new WorkerState();
    try {
      state.recordAgentChangeRequest(parsed, { branch, taskKey, ticketUrl, changedLines });
    } finally {
      state.close();
    }
  } catch (error) {
    console.warn(`⚠️  Could not record agent PR for polling: ${(error as Error).message}`);
  }
}
