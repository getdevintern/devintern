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
import type { ChangeRequestIdentity, CodeHostProvider } from "../code-host/index";
import { configureSqliteConnection } from "./sqlite";
import { buildTicketUrl } from "../task/ticket-url";
import { prepareQueueDbDirectory, resolveQueueDbPath } from "./webhook-queue";
import { notifyPrClosed, notifyPrOpened } from "../notifications/event-rules";
import { isPrRef } from "./pr-ref";
import { parseRunId, RUN_ID_ENV } from "./run-outputs";
import {
  abandonDeferredPrRuns,
  abandonDeferredRunsOnClosedPrs,
  closedPrReason,
} from "./deferred-pr-runs";
import {
  optionalEnum,
  optionalNumber,
  optionalString,
  parseRowObject,
  requireEnum,
  requireNonNegativeInteger,
  requireNumber,
  requireString,
} from "./row-parse";

export interface Cursor {
  source: string;
  cursorValue: string;
  etag?: string;
  updatedAt: number;
}

export type AgentPrState = "open" | "closed";

/**
 * Why a closed agent PR left the open state: `merged`, or `closed` without
 * merging. Unset while open, and for rows closed by a path that could not tell
 * (e.g. a foreign-repo sweep or an inaccessible PR): callers that must know
 * (merged-mode task dependencies) ask the code host and record the answer.
 */
export type AgentPrCloseReason = "merged" | "closed";

const AGENT_PR_CLOSE_REASONS = [
  "merged",
  "closed",
] as const satisfies readonly AgentPrCloseReason[];

const AGENT_PR_STATES = ["open", "closed"] as const satisfies readonly AgentPrState[];
const CODE_HOST_PROVIDERS = [
  "github",
  "gitlab",
  "bitbucket",
] as const satisfies readonly CodeHostProvider[];

/** `worker_meta` key holding the epoch ms of the last executed task drain. */
export const TASK_POLL_LAST_DRAIN_KEY = "task-poll:last-drain-at";

/**
 * `review` = inline review comment, `conversation` = PR issue comment,
 * `review_body` = a review's own body (addressed when the review @mentioned
 * the bot).
 */
export type AddressedCommentType = "review" | "conversation" | "review_body";

export interface AgentPr {
  provider: CodeHostProvider;
  instanceUrl: string;
  projectId?: string;
  projectPath: string;
  changeNumber: number;
  webUrl: string;
  /** @deprecated Use `projectPath`. Retained for GitHub polling compatibility. */
  repo: string; // owner/repo
  /** @deprecated Use `changeNumber`. Retained for GitHub polling compatibility. */
  prNumber: number;
  branch?: string;
  taskKey?: string;
  /**
   * Tracker ticket link, derived from the tracker configured when the PR was
   * created and frozen here. The dashboard replays it verbatim, so switching
   * `TASK_TRACKER` later (or running the dashboard without tracker env) never
   * breaks links for already-created PRs.
   */
  ticketUrl?: string;
  state: AgentPrState;
  /** Set once the PR is known to be closed; see {@link AgentPrCloseReason}. */
  closeReason?: AgentPrCloseReason;
  /**
   * When the PR merged (epoch ms): the host-reported merge time when known,
   * else when the worker first recorded the merge. Absent for open PRs, PRs
   * closed without merging, and rows closed before merges were recorded.
   */
  mergedAt?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Merge facts a code host reports in a PR payload. Unlike
 * {@link AgentPr.mergedAt} (when the worker first noticed), these come from
 * the host, so they order merges correctly.
 */
export interface AgentPrMergeDetails {
  /** When the host merged the PR (epoch ms). */
  mergedAt?: number;
  /** The branch the PR merged into (its base ref at merge time). */
  mergedInto?: string;
  /**
   * Whether {@link mergedInto} is the repo's default branch, when the host
   * payload names the default branch (GitHub does; GitLab MR payloads do not).
   */
  mergedIntoDefault?: boolean;
}

/** SQL parameters for `host_merged_at`, `merged_into`, `merged_into_default`. */
function mergeDetailParams(merge: AgentPrMergeDetails): Array<number | string | null> {
  return [
    merge.mergedAt ?? null,
    merge.mergedInto ?? null,
    merge.mergedIntoDefault === undefined ? null : merge.mergedIntoDefault ? 1 : 0,
  ];
}

/** Consecutive CI-fix bookkeeping for one agent-created PR. */
export interface CiFixState {
  consecutiveFailures: number;
  /** Head SHA where the worker exhausted its budget and escalated. */
  escalatedSha?: string;
}

/**
 * A ticket that already produced a PR.
 *
 * `signal` digests the human-editable fields (summary, description, status,
 * labels) observed immediately after the worker's own post-PR writes, so the
 * worker's own comment/transition does not look like a change and re-arm the
 * ticket. Any later change by a person yields a different signal.
 *
 * `verified` is false when the signal was recorded from a fallback snapshot
 * because the tracker read failed; the gate keeps such a record suppressed
 * until a successful read refreshes it.
 *
 * `updatedStamp` is the tracker's `updated` value observed at the last
 * successful read. The gate compares a sweep's `updated` against it to skip
 * the per-ticket tracker read; persisting it lets that cache survive restarts.
 */
export interface ActionedTask {
  taskKey: string;
  signal: string;
  verified: boolean;
  updatedStamp: string | null;
  pending: boolean;
  fallbackSnapshot: string | null;
  transitioned: boolean;
  transitionStatus: string | null;
  actionedAt: number;
}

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

/** Read the column names of a table from `PRAGMA table_info`. */
function readColumnNames(db: Database, table: string): string[] {
  const context = `PRAGMA table_info(${table})`;
  return db
    .query(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => requireString(parseRowObject(column, context), "name", context));
}

/** Parse one `cursors` row read from SQLite into a {@link Cursor}. */
function parseCursorRow(row: unknown): Cursor {
  const record = parseRowObject(row, "cursors row");
  return {
    source: requireString(record, "source", "cursors row"),
    cursorValue: requireString(record, "cursor_value", "cursors row"),
    etag: optionalString(record, "etag", "cursors row"),
    updatedAt: requireNumber(record, "updated_at", "cursors row"),
  };
}

/** Parse one `agent_prs` row, filling legacy columns the schema no longer writes. */
function parseAgentPrRow(row: unknown): AgentPr {
  const record = parseRowObject(row, "agent_prs row");
  const repo = requireString(record, "repo", "agent_prs row");
  const prNumber = requireNumber(record, "pr_number", "agent_prs row");
  const provider =
    optionalEnum(CODE_HOST_PROVIDERS, record.provider, "provider", "agent_prs row") ?? "github";
  const instanceUrl =
    optionalString(record, "instance_url", "agent_prs row") ??
    (provider === "bitbucket" ? "https://bitbucket.org" : "https://github.com");
  return {
    provider,
    instanceUrl,
    projectId: optionalString(record, "project_id", "agent_prs row"),
    projectPath: optionalString(record, "project_path", "agent_prs row") ?? repo,
    changeNumber: optionalNumber(record, "change_number", "agent_prs row") ?? prNumber,
    webUrl:
      optionalString(record, "web_url", "agent_prs row") ??
      `https://github.com/${repo}/pull/${prNumber}`,
    repo,
    prNumber,
    branch: optionalString(record, "branch", "agent_prs row"),
    taskKey: optionalString(record, "task_key", "agent_prs row"),
    ticketUrl: optionalString(record, "ticket_url", "agent_prs row"),
    state: requireEnum(AGENT_PR_STATES, record.state, "state", "agent_prs row"),
    closeReason: optionalEnum(
      AGENT_PR_CLOSE_REASONS,
      record.close_reason,
      "close_reason",
      "agent_prs row",
    ),
    mergedAt:
      optionalNumber(record, "host_merged_at", "agent_prs row") ??
      optionalNumber(record, "merged_at", "agent_prs row"),
    createdAt: requireNumber(record, "created_at", "agent_prs row"),
    updatedAt: requireNumber(record, "updated_at", "agent_prs row"),
  };
}

/**
 * Poll-cursor kinds that are pure per-change ETag/state snapshots and are safe
 * to drop once the change closes. Losing one only causes an unconditional
 * refetch: CI-failure dedupe lives in the webhook queue's processed-events
 * table and the retry budget in `ci_fix_state`, never in these cursors.
 *
 * Deliberately excluded: `github:prcomments:<repo>#<n>` is a comment
 * high-water mark whose loss could replay already-handled comments.
 */
const PER_CHANGE_CURSOR_KINDS: Record<string, readonly string[]> = {
  // PR-state (reconciler/poller), reviews ETag, and the GitHub CI watcher.
  github: ["pr", "reviews", "cipr", "ciactions", "cistatus"],
  // GitLab CI watcher (namespace `gitlab`); GitLab review polling keeps no
  // per-MR cursors.
  gitlab: ["cipr", "ciactions", "cistatus"],
};

/**
 * Cursor sources the worker keeps per registered change request.
 *
 * GitHub keys use `<repo>#<n>`; the GitLab CI watcher keys use
 * `<instanceUrl>:<projectPath>#<iid>` (see `ciKey` in `gitlab-fleet-events.ts`).
 * Providers without per-change cursors return an empty list.
 */
export function perChangeCursorSources(change: {
  provider: string;
  instanceUrl: string;
  projectPath: string;
  number: number;
}): string[] {
  const kinds = PER_CHANGE_CURSOR_KINDS[change.provider] ?? [];
  const subject =
    change.provider === "gitlab"
      ? `${change.instanceUrl}:${change.projectPath}#${change.number}`
      : `${change.projectPath}#${change.number}`;
  return kinds.map((kind) => `${change.provider}:${kind}:${subject}`);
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
    this.initializeSchema();
  }

  /** Create tables if they do not exist. */
  private initializeSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS cursors (
        source TEXT PRIMARY KEY,
        cursor_value TEXT NOT NULL,
        etag TEXT,
        updated_at INTEGER NOT NULL
      )
    `);

    this.initializeAgentPrSchema();
    this.addAgentPrCloseColumns();

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_agent_prs_state
      ON agent_prs(state)
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS worker_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS addressed_comments (
        repo TEXT NOT NULL,
        comment_type TEXT NOT NULL,
        comment_id INTEGER NOT NULL,
        addressed_at INTEGER NOT NULL,
        PRIMARY KEY (repo, comment_type, comment_id)
      )
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS ci_fix_state (
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        escalated_sha TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (repo, pr_number)
      )
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS actioned_tasks (
        source TEXT NOT NULL,
        task_key TEXT NOT NULL,
        signal TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 1,
        updated_stamp TEXT,
        pending INTEGER NOT NULL DEFAULT 0,
        fallback_snapshot TEXT,
        transitioned INTEGER NOT NULL DEFAULT 0,
        transition_status TEXT,
        actioned_at INTEGER NOT NULL,
        PRIMARY KEY (source, task_key)
      )
    `);

    // Databases created before `verified` recorded every marker from a
    // successful read, so backfilling 1 preserves their behavior.
    const actionedColumns = readColumnNames(this.db, "actioned_tasks");
    if (!actionedColumns.includes("verified")) {
      this.db.run("ALTER TABLE actioned_tasks ADD COLUMN verified INTEGER NOT NULL DEFAULT 1");
    }
    // Older rows have no persisted stamp; the gate simply reads once and
    // backfills it, so no data migration is needed.
    if (!actionedColumns.includes("updated_stamp")) {
      this.db.run("ALTER TABLE actioned_tasks ADD COLUMN updated_stamp TEXT");
    }
    for (const [name, definition] of [
      ["pending", "INTEGER NOT NULL DEFAULT 0"],
      ["fallback_snapshot", "TEXT"],
      ["transitioned", "INTEGER NOT NULL DEFAULT 0"],
      ["transition_status", "TEXT"],
    ]) {
      if (!actionedColumns.includes(name)) {
        this.db.run(`ALTER TABLE actioned_tasks ADD COLUMN ${name} ${definition}`);
      }
    }
  }

  /** Create or migrate the change-request registry without losing legacy rows. */
  private initializeAgentPrSchema(): void {
    const existing = this.db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_prs'")
      .get();

    if (!existing) {
      this.createAgentPrTable();
      return;
    }

    const columns = readColumnNames(this.db, "agent_prs");
    // Provider-aware registries get merge columns from addAgentPrCloseColumns;
    // existing closed rows keep them NULL (merge vs. close is unknown for them).
    if (columns.includes("provider")) return;

    const hasTicketUrl = columns.includes("ticket_url");
    this.db.transaction(() => {
      this.db.run("ALTER TABLE agent_prs RENAME TO agent_prs_legacy");
      this.createAgentPrTable();
      this.db.run(`
        INSERT INTO agent_prs (
          provider, instance_url, project_path, change_number, web_url,
          repo, pr_number, branch, task_key, ticket_url, state, created_at, updated_at
        )
        SELECT
          'github', 'https://github.com', repo, pr_number,
          'https://github.com/' || repo || '/pull/' || pr_number,
          repo, pr_number, branch, task_key, ${hasTicketUrl ? "ticket_url" : "NULL"},
          state, created_at, updated_at
        FROM agent_prs_legacy
      `);
      this.db.run("DROP TABLE agent_prs_legacy");
    })();
  }

  /**
   * Add the merge-outcome columns to a registry created before they existed.
   * A concurrent opener racing the same `ALTER TABLE` sees SQLite's
   * duplicate-column error, which means the migration already applied.
   */
  private addAgentPrCloseColumns(): void {
    const columns = readColumnNames(this.db, "agent_prs");
    for (const [name, definition] of [
      ["close_reason", "TEXT"],
      ["merged_at", "INTEGER"],
      ["host_merged_at", "INTEGER"],
      ["merged_into", "TEXT"],
      ["merged_into_default", "INTEGER"],
    ]) {
      if (columns.includes(name)) continue;
      try {
        this.db.run(`ALTER TABLE agent_prs ADD COLUMN ${name} ${definition}`);
      } catch (error) {
        if (!/duplicate column name/i.test((error as Error).message)) throw error;
      }
    }
  }

  /**
   * Create the provider-aware change-request registry. `IF NOT EXISTS` because
   * concurrent processes opening a fresh DB can all pass the existence check
   * in {@link initializeAgentPrSchema} before any of them creates the table.
   */
  private createAgentPrTable(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS agent_prs (
        provider TEXT NOT NULL,
        instance_url TEXT NOT NULL,
        project_id TEXT,
        project_path TEXT NOT NULL,
        change_number INTEGER NOT NULL,
        web_url TEXT NOT NULL,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        branch TEXT,
        task_key TEXT,
        ticket_url TEXT,
        state TEXT NOT NULL DEFAULT 'open',
        close_reason TEXT,
        merged_at INTEGER,
        host_merged_at INTEGER,
        merged_into TEXT,
        merged_into_default INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, instance_url, project_path, change_number)
      )
    `);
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
    metadata: { branch?: string; taskKey?: string; ticketUrl?: string } = {},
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
         repo, pr_number, branch, task_key, ticket_url, state, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
       ON CONFLICT(provider, instance_url, project_path, change_number) DO UPDATE SET
         project_id = excluded.project_id,
         web_url = excluded.web_url,
         repo = excluded.repo,
         pr_number = excluded.pr_number,
         branch = excluded.branch,
         task_key = excluded.task_key,
         ticket_url = excluded.ticket_url,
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
   * {@link mapAgentPrRows}): one corrupted row is skipped rather than aborting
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

    return this.mapAgentPrRows(rows);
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
    return this.mapAgentPrRows(rows);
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
    return this.mapAgentPrRows(rows);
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
  listMergedAgentPrMerges(): { repo: string; prNumber: number; mergedAt: number | null }[] {
    const columns = readColumnNames(this.db, "agent_prs");
    if (!columns.includes("merged_at")) return [];
    // Host merge time is authoritative; the worker clock is the fallback.
    const mergedAt = columns.includes("host_merged_at")
      ? "COALESCE(host_merged_at, merged_at)"
      : "merged_at";
    // `close_reason` identifies legacy rows merged before their timestamp was
    // written; without the column only timestamped merges are known.
    const where = columns.includes("close_reason")
      ? "(close_reason = 'merged' OR merged_at IS NOT NULL)"
      : "merged_at IS NOT NULL";
    const rows = this.db
      .query(
        `SELECT repo, pr_number, ${mergedAt} AS merged_at FROM agent_prs
         WHERE state = 'closed' AND ${where}`,
      )
      .all() as { repo: unknown; pr_number: unknown; merged_at: number | null }[];
    // SQLite does not enforce column types: skip a corrupted row (like
    // `mapAgentPrRows`) rather than let it throw in the stats computation.
    return rows.flatMap((row) =>
      isPrRef(row) ? [{ repo: row.repo, prNumber: row.pr_number, mergedAt: row.merged_at }] : [],
    );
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
   * the host's merge time rather than now.
   *
   * @returns Whether a row was updated
   */
  recordAgentPrCloseReason(
    repo: string,
    prNumber: number,
    reason: AgentPrCloseReason,
    merge: AgentPrMergeDetails = {},
  ): boolean {
    const [hostMergedAt, mergedInto, mergedIntoDefault] = mergeDetailParams(merge);
    return (
      this.db.run(
        `UPDATE agent_prs SET close_reason = ?, updated_at = ?,
           merged_at = CASE WHEN ? = 'merged' THEN COALESCE(merged_at, ?) ELSE merged_at END,
           host_merged_at = COALESCE(?, host_merged_at),
           merged_into = COALESCE(?, merged_into),
           merged_into_default = COALESCE(?, merged_into_default)
         WHERE provider = 'github' AND repo = ? AND pr_number = ?
           AND state = 'closed' AND close_reason IS NULL`,
        [
          reason,
          Date.now(),
          reason,
          hostMergedAt,
          hostMergedAt,
          mergedInto,
          mergedIntoDefault,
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
   * Map both legacy readonly schemas and the provider-aware schema.
   *
   * Deliberately per-row tolerant (mirrors `WebhookQueue.getAllRateLimits`): a
   * malformed `agent_prs` row is skipped and logged rather than throwing, so a
   * single corrupted row cannot stall the recurring loop that reads the watch
   * list. Fail-fast schema validation lives in `parseAgentPrRow`.
   */
  private mapAgentPrRows(rows: unknown[]): AgentPr[] {
    const result: AgentPr[] = [];
    for (const row of rows) {
      try {
        result.push(parseAgentPrRow(row));
      } catch (error) {
        console.warn(
          `⚠️  [WorkerState] skipping malformed agent_prs row: ${(error as Error).message}`,
        );
      }
    }
    return result;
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
    const allowed = [...allowedRepos];
    if (allowed.length === 0) {
      return [];
    }
    const placeholders = allowed.map(() => "?").join(", ");
    const foreign = this.db
      .query(
        `SELECT repo, pr_number FROM agent_prs
         WHERE state = 'open' AND provider = 'github' AND repo NOT IN (${placeholders})`,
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
       WHERE state = 'open' AND provider = 'github' AND repo NOT IN (${placeholders})`,
      [Date.now(), ...allowed],
    );
    // A closed PR resolves the escalations about it, same as markAgentPrClosed.
    for (const pr of foreign) {
      this.notifyClosed(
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
      const now = Date.now();
      const { changes } = this.db.run(
        `UPDATE agent_prs SET state = 'closed', updated_at = ?,
           close_reason = COALESCE(?, close_reason),
           merged_at = CASE WHEN ? = 'merged' THEN COALESCE(merged_at, ?) ELSE merged_at END,
           host_merged_at = COALESCE(?, host_merged_at),
           merged_into = COALESCE(?, merged_into),
           merged_into_default = COALESCE(?, merged_into_default)
         WHERE provider = 'github' AND repo = ? AND pr_number = ?`,
        [now, reason ?? null, reason ?? null, now, ...mergeDetailParams(merge), repo, prNumber],
      );
      // No registry row: the cursors may belong to another subsystem.
      if (changes > 0) this.clearPrCursors(repo, prNumber);
      return changes > 0;
    })();
    if (closed) {
      this.notifyClosed(
        "SELECT web_url, close_reason FROM agent_prs WHERE provider = 'github' AND repo = ? AND pr_number = ?",
        [repo, prNumber],
        `https://github.com/${repo}/pull/${prNumber}`,
      );
    }
  }

  /**
   * Resolve escalations about a PR that just closed and settle its deferred
   * PR-driven runs, whose retry can no longer come (best-effort, never throws).
   */
  private notifyClosed(query: string, params: Array<string | number>, fallbackUrl?: string): void {
    const row = this.readClosedPr(query, params);
    const url = row?.web_url ?? fallbackUrl;
    if (!url) return;
    try {
      notifyPrClosed(this.db, url);
    } catch (error) {
      console.warn(`⚠️  Notification (pr-closed) failed: ${(error as Error).message}`);
    }
    try {
      abandonDeferredPrRuns(this.db, { prUrl: url }, closedPrReason(row?.close_reason));
    } catch (error) {
      console.warn(`⚠️  Could not settle deferred runs for ${url}: ${(error as Error).message}`);
    }
  }

  private readClosedPr(
    query: string,
    params: Array<string | number>,
  ): { web_url: string | null; close_reason: string | null } | null {
    try {
      return this.db.query(query).get(...params) as {
        web_url: string | null;
        close_reason: string | null;
      } | null;
    } catch (error) {
      console.warn(`⚠️  Could not read the closed PR's record: ${(error as Error).message}`);
      return null;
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
      this.notifyClosed(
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
    const now = Date.now();
    return this.db.run(
      `UPDATE agent_prs SET state = 'closed', updated_at = ?,
         close_reason = COALESCE(?, close_reason),
         merged_at = CASE WHEN ? = 'merged' THEN COALESCE(merged_at, ?) ELSE merged_at END,
         host_merged_at = COALESCE(?, host_merged_at),
         merged_into = COALESCE(?, merged_into),
         merged_into_default = COALESCE(?, merged_into_default)
       WHERE provider = ? AND instance_url = ?
         AND COALESCE(project_id, '') = COALESCE(?, '')
         AND project_path = ? AND change_number = ?`,
      [
        now,
        reason ?? null,
        reason ?? null,
        now,
        ...mergeDetailParams(merge),
        identity.provider,
        identity.instanceUrl,
        identity.projectId ?? null,
        identity.projectPath,
        identity.number,
      ],
    ).changes;
  }

  /**
   * Read CI autofix retry state, defaulting to a fresh budget only when no row
   * exists. A malformed row throws so corruption cannot reset the retry cap.
   * The periodic watcher catches the error per PR and continues polling other
   * PRs; a fully green CI result can repair the row safely.
   */
  getCiFixState(repo: string, prNumber: number): CiFixState {
    const row = this.db
      .query(
        `SELECT consecutive_failures, escalated_sha FROM ci_fix_state
         WHERE repo = ? AND pr_number = ?`,
      )
      .get(repo, prNumber);
    if (!row) {
      return { consecutiveFailures: 0 };
    }
    const record = parseRowObject(row, "ci_fix_state row");
    return {
      consecutiveFailures: requireNonNegativeInteger(
        record,
        "consecutive_failures",
        "ci_fix_state row",
      ),
      escalatedSha: optionalString(record, "escalated_sha", "ci_fix_state row"),
    };
  }

  /** Persist CI autofix retry state. */
  setCiFixState(repo: string, prNumber: number, state: CiFixState): void {
    this.db.run(
      `INSERT INTO ci_fix_state (repo, pr_number, consecutive_failures, escalated_sha, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(repo, pr_number) DO UPDATE SET
         consecutive_failures = excluded.consecutive_failures,
         escalated_sha = excluded.escalated_sha,
         updated_at = excluded.updated_at`,
      [repo, prNumber, state.consecutiveFailures, state.escalatedSha ?? null, Date.now()],
    );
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
    if (!row) return null;
    const record = parseRowObject(row, "actioned_tasks row");
    return {
      taskKey: requireString(record, "task_key", "actioned_tasks row"),
      signal: requireString(record, "signal", "actioned_tasks row"),
      verified: optionalNumber(record, "verified", "actioned_tasks row") !== 0,
      updatedStamp: optionalString(record, "updated_stamp", "actioned_tasks row") ?? null,
      pending: optionalNumber(record, "pending", "actioned_tasks row") === 1,
      fallbackSnapshot: optionalString(record, "fallback_snapshot", "actioned_tasks row") ?? null,
      transitioned: optionalNumber(record, "transitioned", "actioned_tasks row") === 1,
      transitionStatus: optionalString(record, "transition_status", "actioned_tasks row") ?? null,
      actionedAt: requireNumber(record, "actioned_at", "actioned_tasks row"),
    };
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
 */
export function recordAgentPrFromUrl(
  prUrl: string,
  branch?: string,
  taskKey?: string,
  identity?: ChangeRequestIdentity,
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
      state.recordAgentChangeRequest(parsed, { branch, taskKey, ticketUrl });
    } finally {
      state.close();
    }
  } catch (error) {
    console.warn(`⚠️  Could not record agent PR for polling: ${(error as Error).message}`);
  }
}
