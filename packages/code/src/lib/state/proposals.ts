/**
 * Pending change proposals from the configuration assistant (`devintern mcp`).
 *
 * The assistant never changes anything itself: its `propose_*` tools store a
 * row here, and a human applies or discards it (`devintern worker proposals`,
 * later the dashboard). Rows live in the workspace `queue.db` next to the run
 * records, outside any repo checkout, and are kept after they are applied or
 * discarded as history.
 *
 * A proposal is applied at most once: {@link ProposalStore.claim} moves it
 * from `pending` to `applying` in one conditional `UPDATE`, so of two
 * concurrent appliers exactly one wins. An apply that fails before changing
 * anything releases the claim back to `pending` with the error recorded.
 * A claim whose process died (Ctrl-C during the reload wait, a crash) is
 * stale after {@link STALE_APPLY_MS}; a stale `applying` row can be claimed
 * again or discarded, so an interrupted apply never strands a proposal.
 */

import { constants, Database } from "bun:sqlite";
import { randomBytes } from "crypto";
import { existsSync, statSync } from "fs";
import { z } from "zod";

import {
  parseRowObject,
  optionalNumber,
  optionalString,
  requireEnum,
  requireNumber,
  requireString,
} from "./row-parse";
import { configureSqliteConnection } from "./sqlite";
import { prepareQueueDbDirectory } from "./webhook-queue";

export const PROPOSAL_KINDS = [
  "workspace_config",
  "task",
  "run_automation",
  "pr_feedback",
  "automation_prompt",
] as const;

export const PROPOSAL_STATUSES = ["pending", "applying", "applied", "discarded"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/**
 * How long an `applying` claim is trusted. Applying takes seconds (a 10s
 * reload wait, a 15s dashboard trigger), so a claim this old belongs to a
 * process that was interrupted.
 */
export const STALE_APPLY_MS = 10 * 60_000;

/** Whether a proposal is `applying` under a claim older than {@link STALE_APPLY_MS}. */
export function isStaleApplying(proposal: Proposal, now: number = Date.now()): boolean {
  return proposal.status === "applying" && proposal.updatedAt <= now - STALE_APPLY_MS;
}

/** Rows a claim or discard may take: pending, or applying under a stale claim. */
const CLAIMABLE = "(status = 'pending' OR (status = 'applying' AND updated_at <= ?))";

/** A replacement `workspace.toml`, valid when it was proposed. */
export const WorkspaceConfigProposalPayload = z.object({
  /** sha256 of the `workspace.toml` the change was made against. */
  baseHash: z.string(),
  /** Full new file text (inline secrets restored; never shown to the assistant). */
  text: z.string(),
  /** Unified diff against the base, with inline secret values redacted. */
  diff: z.string(),
  /** Startup-only settings the change touches; the running worker needs a restart for them. */
  restartRequired: z.array(z.string()).optional(),
});
export type WorkspaceConfigProposalPayload = z.infer<typeof WorkspaceConfigProposalPayload>;

/** A one-off task for a workspace repo (applied like `devintern worker add`). */
export const TaskProposalPayload = z.object({
  repo: z.string(),
  title: z.string(),
  body: z.string(),
  idempotencyKey: z.string().optional(),
  /** Run the task follows up on (becomes the task's `parent_run_id`). */
  parentRunId: z.number().int().positive().optional(),
  /** Suggestion of {@link parentRunId} the task delegates; marked `delegated` when applied. */
  suggestionId: z.string().optional(),
});
export type TaskProposalPayload = z.infer<typeof TaskProposalPayload>;

/** One manual run of a configured automation (applied like the dashboard's Run now). */
export const RunAutomationProposalPayload = z.object({ automationId: z.string() });
export type RunAutomationProposalPayload = z.infer<typeof RunAutomationProposalPayload>;

/**
 * A request for DevIntern to change one of its own PRs (applied by sending it
 * straight to the worker's PR feedback pipeline).
 */
export const PrFeedbackProposalPayload = z.object({
  /** `[[repos]] name` of the PR's repository. */
  repo: z.string(),
  /** Code-host project (`owner/name`) the PR lives in. */
  slug: z.string(),
  prNumber: z.number().int().positive(),
  prUrl: z.string(),
  /** The change request text. */
  body: z.string(),
  /** Also post the text as a plain PR comment (without a bot mention) when applied. */
  alsoPostComment: z.boolean().optional(),
});
export type PrFeedbackProposalPayload = z.infer<typeof PrFeedbackProposalPayload>;

/** A replacement for the prompt file of an automation. */
export const AutomationPromptProposalPayload = z.object({
  /** The automation the change was asked for; its `prompt_file` names the file. */
  automationId: z.string(),
  /** The file, relative to the workspace home (`prompts/<name>.md`). */
  path: z.string(),
  /** Every automation reading the file when it was proposed. */
  automationIds: z.array(z.string()),
  /** sha256 of the file the change was made against. */
  baseHash: z.string(),
  /** Full new file text. */
  text: z.string(),
  /** Unified diff against the base. */
  diff: z.string(),
});
export type AutomationPromptProposalPayload = z.infer<typeof AutomationPromptProposalPayload>;

/** What applying a proposal did, shown by `proposals show` and kept as history. */
export const ProposalResult = z.object({
  summary: z.string(),
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type ProposalResult = z.infer<typeof ProposalResult>;

interface ProposalBase {
  id: string;
  status: ProposalStatus;
  createdAt: number;
  updatedAt: number;
  rationale?: string;
  appliedAt?: number;
  discardedAt?: number;
  /** Why the last apply attempt failed (the proposal stayed pending). */
  lastError?: string;
  result?: ProposalResult;
  /**
   * Who applied or discarded it: a dashboard caller (`dashboard:local`,
   * `dashboard:<login>`, …) or `cli` for `devintern worker proposals`.
   */
  actor?: string;
}

export type Proposal =
  | (ProposalBase & { kind: "workspace_config"; payload: WorkspaceConfigProposalPayload })
  | (ProposalBase & { kind: "task"; payload: TaskProposalPayload })
  | (ProposalBase & { kind: "run_automation"; payload: RunAutomationProposalPayload })
  | (ProposalBase & { kind: "pr_feedback"; payload: PrFeedbackProposalPayload })
  | (ProposalBase & { kind: "automation_prompt"; payload: AutomationPromptProposalPayload });

/** Input of {@link ProposalStore.create}. */
export type NewProposal =
  | { kind: "workspace_config"; payload: WorkspaceConfigProposalPayload; rationale?: string }
  | { kind: "task"; payload: TaskProposalPayload; rationale?: string }
  | { kind: "run_automation"; payload: RunAutomationProposalPayload; rationale?: string }
  | { kind: "pr_feedback"; payload: PrFeedbackProposalPayload; rationale?: string }
  | { kind: "automation_prompt"; payload: AutomationPromptProposalPayload; rationale?: string };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS assistant_proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  rationale TEXT,
  payload TEXT NOT NULL,
  applied_at INTEGER,
  discarded_at INTEGER,
  last_error TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_assistant_proposals_created ON assistant_proposals (created_at DESC);
`;

/** Create the proposals table (idempotent; safe for concurrent first openers). */
export function initProposalSchema(db: Database): void {
  db.run(SCHEMA);
  // Added after the first release; a concurrent opener may have added it.
  try {
    db.run("ALTER TABLE assistant_proposals ADD COLUMN actor TEXT");
  } catch (error) {
    if (!/duplicate column name/i.test((error as Error).message)) throw error;
  }
}

const ROW_CONTEXT = "assistant_proposals row";

function parseJsonColumn(text: string, column: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${ROW_CONTEXT}: column "${column}" is not valid JSON`);
  }
}

/** Parse one row at the read boundary into a {@link Proposal}. */
function parseProposalRow(value: unknown): Proposal {
  const row = parseRowObject(value, ROW_CONTEXT);
  const kind = requireEnum(PROPOSAL_KINDS, row.kind, "kind", ROW_CONTEXT);
  const resultText = optionalString(row, "result", ROW_CONTEXT);
  const base: ProposalBase = {
    id: requireString(row, "id", ROW_CONTEXT),
    status: requireEnum(PROPOSAL_STATUSES, row.status, "status", ROW_CONTEXT),
    createdAt: requireNumber(row, "created_at", ROW_CONTEXT),
    updatedAt: requireNumber(row, "updated_at", ROW_CONTEXT),
    rationale: optionalString(row, "rationale", ROW_CONTEXT),
    appliedAt: optionalNumber(row, "applied_at", ROW_CONTEXT),
    discardedAt: optionalNumber(row, "discarded_at", ROW_CONTEXT),
    lastError: optionalString(row, "last_error", ROW_CONTEXT),
    actor: optionalString(row, "actor", ROW_CONTEXT),
    result:
      resultText === undefined
        ? undefined
        : ProposalResult.parse(parseJsonColumn(resultText, "result")),
  };
  const payload = parseJsonColumn(requireString(row, "payload", ROW_CONTEXT), "payload");
  switch (kind) {
    case "workspace_config":
      return { ...base, kind, payload: WorkspaceConfigProposalPayload.parse(payload) };
    case "task":
      return { ...base, kind, payload: TaskProposalPayload.parse(payload) };
    case "run_automation":
      return { ...base, kind, payload: RunAutomationProposalPayload.parse(payload) };
    case "pr_feedback":
      return { ...base, kind, payload: PrFeedbackProposalPayload.parse(payload) };
    case "automation_prompt":
      return { ...base, kind, payload: AutomationPromptProposalPayload.parse(payload) };
  }
}

/** Short, unguessable proposal id (`p_` + 10 hex chars). */
function newProposalId(): string {
  return `p_${randomBytes(5).toString("hex")}`;
}

/** Error codes from opening a WAL database whose `-shm` file cannot be created. */
const READONLY_OPEN_CODES = new Set(["SQLITE_READONLY_DIRECTORY", "SQLITE_CANTOPEN"]);

/** Whether `<db>-wal` exists with content an immutable open would ignore. */
function hasPendingWal(dbPath: string): boolean {
  const size = statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  return size > 0;
}

function hasProposalsTable(db: Database): boolean {
  return (
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assistant_proposals'")
      .get() !== null
  );
}

/**
 * Open `queue.db` for reading only, without DDL. A WAL database in a
 * read-only directory with no live writer has no `-shm` file and SQLite
 * cannot create one, so the plain readonly open fails; that case falls back
 * to an `immutable` open (no locking, safe because nothing is writing).
 * An immutable open ignores the `-wal` file, so the fallback is refused when
 * a non-empty `-wal` exists (for example left by a crashed writer): its
 * un-checkpointed commits would silently read as missing rows.
 * Returns the connection and whether the proposals table exists.
 */
function openReadonly(dbPath: string): { db: Database; hasTable: boolean } {
  const db = new Database(dbPath, { readonly: true });
  try {
    configureSqliteConnection(db, { readonly: true });
    return { db, hasTable: hasProposalsTable(db) };
  } catch (error) {
    db.close();
    if (!READONLY_OPEN_CODES.has((error as { code?: string }).code ?? "")) throw error;
  }
  if (hasPendingWal(dbPath))
    throw new Error(
      `${dbPath}-wal has un-checkpointed changes and the directory is read-only; open queue.db once with write access to checkpoint it`,
    );
  const immutable = new Database(
    `file:${encodeURI(dbPath)}?immutable=1`,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
  try {
    return { db: immutable, hasTable: hasProposalsTable(immutable) };
  } catch (error) {
    immutable.close();
    throw error;
  }
}

/** SQLite-backed proposal store in the workspace database. */
export class ProposalStore {
  private db: Database | null = null;
  /** Readonly mode: whether the opened `queue.db` has the proposals table. */
  private readonlyHasTable = false;

  /**
   * @param dbPath - Workspace `queue.db`
   * @param options - `readonly` opens the DB without creating dirs, tables, or
   *                  columns, for listing where `~/.devintern` is not
   *                  writable; a missing file or table reads as no proposals,
   *                  and writes throw
   */
  constructor(
    private readonly dbPath: string,
    private readonly options: { readonly?: boolean } = {},
  ) {}

  private ensureDb(): Database {
    if (this.db) return this.db;
    if (this.options.readonly) throw new Error("ProposalStore was opened readonly");
    prepareQueueDbDirectory(this.dbPath);
    this.db = new Database(this.dbPath);
    configureSqliteConnection(this.db);
    initProposalSchema(this.db);
    return this.db;
  }

  /** The connection to read from, or null when there is nothing to read. */
  private readDb(): Database | null {
    if (!this.options.readonly) return this.ensureDb();
    if (!this.db) {
      if (!existsSync(this.dbPath)) return null;
      const opened = openReadonly(this.dbPath);
      this.db = opened.db;
      this.readonlyHasTable = opened.hasTable;
    }
    return this.readonlyHasTable ? this.db : null;
  }

  /** Store a new pending proposal. */
  create(input: NewProposal, now: number = Date.now()): Proposal {
    const db = this.ensureDb();
    const id = newProposalId();
    db.run(
      `INSERT INTO assistant_proposals (id, kind, status, created_at, updated_at, rationale, payload)
       VALUES (?, ?, 'pending', ?, ?, ?, ?)`,
      [id, input.kind, now, now, input.rationale ?? null, JSON.stringify(input.payload)],
    );
    const created = this.get(id);
    if (!created) throw new Error(`proposal ${id} was not stored`);
    return created;
  }

  /** One proposal, or null when the id is unknown. */
  get(id: string): Proposal | null {
    const db = this.readDb();
    if (!db) return null;
    const row = db.query("SELECT * FROM assistant_proposals WHERE id = ?").get(id);
    return row ? parseProposalRow(row) : null;
  }

  /** Proposals newest first, optionally only some statuses. */
  list(
    options: { status?: ProposalStatus | readonly ProposalStatus[]; limit?: number } = {},
  ): Proposal[] {
    const limit = options.limit ?? 100;
    const statuses = options.status === undefined ? [] : [options.status].flat();
    const db = this.readDb();
    if (!db) return [];
    const rows = statuses.length
      ? db
          .query(
            `SELECT * FROM assistant_proposals WHERE status IN (${statuses.map(() => "?").join(", ")})
             ORDER BY created_at DESC, id LIMIT ?`,
          )
          .all(...statuses, limit)
      : db
          .query("SELECT * FROM assistant_proposals ORDER BY created_at DESC, id LIMIT ?")
          .all(limit);
    return rows.map(parseProposalRow);
  }

  /**
   * Claim a pending proposal (or one under a stale claim) for applying.
   * Returns false when it is applied, discarded, or being applied elsewhere.
   */
  claim(id: string, now: number = Date.now()): boolean {
    const result = this.ensureDb().run(
      `UPDATE assistant_proposals SET status = 'applying', updated_at = ? WHERE id = ? AND ${CLAIMABLE}`,
      [now, id, now - STALE_APPLY_MS],
    );
    return result.changes === 1;
  }

  /** Record a successful apply of a claimed proposal, and who applied it. */
  markApplied(
    id: string,
    result: ProposalResult,
    now: number = Date.now(),
    actor: string | null = null,
  ): void {
    this.ensureDb().run(
      `UPDATE assistant_proposals
       SET status = 'applied', applied_at = ?, updated_at = ?, result = ?, last_error = NULL,
           actor = ?
       WHERE id = ? AND status = 'applying'`,
      [now, now, JSON.stringify(result), actor, id],
    );
  }

  /** Replace a claimed proposal's payload (a person's edits made when applying it). */
  updateClaimedPayload(id: string, payload: PrFeedbackProposalPayload): void {
    this.ensureDb().run(
      `UPDATE assistant_proposals SET payload = ? WHERE id = ? AND status = 'applying'`,
      [JSON.stringify(payload), id],
    );
  }

  /** Return a claimed proposal to `pending` after an apply that changed nothing. */
  release(id: string, error: string, now: number = Date.now()): void {
    this.ensureDb().run(
      `UPDATE assistant_proposals SET status = 'pending', updated_at = ?, last_error = ?
       WHERE id = ? AND status = 'applying'`,
      [now, error, id],
    );
  }

  /** Discard a pending proposal (or one under a stale claim); false otherwise. */
  discard(id: string, now: number = Date.now(), actor: string | null = null): boolean {
    const result = this.ensureDb().run(
      `UPDATE assistant_proposals SET status = 'discarded', discarded_at = ?, updated_at = ?,
         actor = ?
       WHERE id = ? AND ${CLAIMABLE}`,
      [now, now, actor, id, now - STALE_APPLY_MS],
    );
    return result.changes === 1;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}
