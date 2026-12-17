/**
 * Orchestrator plans: a goal, a shared contract, and tasks with dependencies.
 *
 * A plan is proposed by an agent (`propose_plan`, stored as `draft`), enqueued
 * atomically by a person (`enqueue_plan`, which turns every `plan_tasks` row
 * into an ad-hoc `injected_tasks` row and sets the plan `active`), and settles
 * as `completed` once every task is settled, or `cancelled`. Plans are
 * standalone: no chat or session owns one; they refer to a plan by id.
 *
 * Rows live in the workspace `queue.db`. `plan_events` is an append-only log
 * of what happened to a plan (proposed, enqueued, cancelled, completed, task
 * state changes, supervisor actions with their reasons).
 */

import { Database } from "bun:sqlite";
import { randomBytes } from "crypto";
import { existsSync } from "fs";

import type { DependencyMode } from "../dependencies/gate";
import {
  optionalString,
  parseRowObject,
  requireEnum,
  requireNumber,
  requireString,
} from "./row-parse";
import { initSupervisionSchema, PlanSupervisionStore } from "./plan-supervision";
import { initPlanThreadSchema, setProposerThread } from "./plan-thread-reports";
import type { PlanThreadChoice } from "./plan-thread-reports";
import { configureSqliteConnection } from "./sqlite";
import { prepareQueueDbDirectory } from "./webhook-queue";

export const PLAN_STATUSES = ["draft", "active", "completed", "cancelled"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** A stored plan (without its tasks and events). */
export interface Plan {
  id: string;
  title: string;
  goal: string;
  /** Markdown appended to every task's brief at enqueue. */
  contract: string;
  status: PlanStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** One task of a plan, as proposed. */
export interface PlanTask {
  planId: string;
  /** Plan-local id other tasks name in `dependsOn`. */
  localId: string;
  title: string;
  /** The task's own brief, without the contract. */
  brief: string;
  repo: string;
  dependsOn: string[];
  dependencyMode?: DependencyMode;
  harness?: string;
  model?: string;
  effort?: string;
  reviewPolicy?: string;
  /** Ad-hoc task key, set once the plan is enqueued. */
  taskKey?: string;
}

/** A task as a caller proposes it (before it has a plan id or task key). */
export type NewPlanTask = Omit<PlanTask, "planId" | "taskKey">;

/** A plan as a caller proposes it. */
export interface NewPlan {
  title: string;
  goal: string;
  contract: string;
  createdBy: string;
  tasks: readonly NewPlanTask[];
  /** Advisory findings shown with the plan (recorded on its `proposed` event). */
  warnings?: readonly string[];
  /** The host thread to report the plan back to, or the proposer's opt-out. */
  thread?: PlanThreadChoice;
}

/** One entry of a plan's append-only log. */
export interface PlanEvent {
  id: number;
  planId: string;
  at: number;
  kind: string;
  actor: string;
  detail: Record<string, unknown>;
}

/** Create the plan tables. Safe to run concurrently and repeatedly. */
export function initPlanSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      contract TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_tasks (
      plan_id TEXT NOT NULL,
      local_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      title TEXT NOT NULL,
      brief TEXT NOT NULL,
      repo TEXT NOT NULL,
      depends_on TEXT NOT NULL DEFAULT '[]',
      dependency_mode TEXT,
      harness TEXT,
      model TEXT,
      effort TEXT,
      review_policy TEXT,
      task_key TEXT,
      PRIMARY KEY (plan_id, local_id)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '{}'
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_reports (
      plan_id TEXT PRIMARY KEY,
      markdown TEXT NOT NULL,
      outcome TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_plans_status ON plans(status)");
  db.run("CREATE INDEX IF NOT EXISTS idx_plan_tasks_key ON plan_tasks(task_key)");
  initSupervisionSchema(db);
  initPlanThreadSchema(db);
  db.run("CREATE INDEX IF NOT EXISTS idx_plan_events_plan ON plan_events(plan_id, id)");
}

const PLAN_CONTEXT = "plans row";
const TASK_CONTEXT = "plan_tasks row";
const EVENT_CONTEXT = "plan_events row";

function parsePlanRow(value: unknown): Plan {
  const row = parseRowObject(value, PLAN_CONTEXT);
  return {
    id: requireString(row, "id", PLAN_CONTEXT),
    title: requireString(row, "title", PLAN_CONTEXT),
    goal: requireString(row, "goal", PLAN_CONTEXT),
    contract: requireString(row, "contract", PLAN_CONTEXT),
    status: requireEnum(PLAN_STATUSES, row.status, "status", PLAN_CONTEXT),
    createdBy: requireString(row, "created_by", PLAN_CONTEXT),
    createdAt: requireNumber(row, "created_at", PLAN_CONTEXT),
    updatedAt: requireNumber(row, "updated_at", PLAN_CONTEXT),
  };
}

function parseStringArray(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parseTaskRow(value: unknown): PlanTask {
  const row = parseRowObject(value, TASK_CONTEXT);
  const mode = optionalString(row, "dependency_mode", TASK_CONTEXT);
  const optional = (column: string, key: string) => {
    const text = optionalString(row, column, TASK_CONTEXT);
    return text === undefined ? {} : { [key]: text };
  };
  return {
    planId: requireString(row, "plan_id", TASK_CONTEXT),
    localId: requireString(row, "local_id", TASK_CONTEXT),
    title: requireString(row, "title", TASK_CONTEXT),
    brief: requireString(row, "brief", TASK_CONTEXT),
    repo: requireString(row, "repo", TASK_CONTEXT),
    dependsOn: parseStringArray(requireString(row, "depends_on", TASK_CONTEXT)),
    ...(mode === "merged" || mode === "stacked" ? { dependencyMode: mode } : {}),
    ...optional("harness", "harness"),
    ...optional("model", "model"),
    ...optional("effort", "effort"),
    ...optional("review_policy", "reviewPolicy"),
    ...optional("task_key", "taskKey"),
  };
}

function parseEventRow(value: unknown): PlanEvent {
  const row = parseRowObject(value, EVENT_CONTEXT);
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(requireString(row, "detail", EVENT_CONTEXT));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      detail = parsed as Record<string, unknown>;
    }
  } catch {
    // A malformed detail reads as empty rather than hiding the event.
  }
  return {
    id: requireNumber(row, "id", EVENT_CONTEXT),
    planId: requireString(row, "plan_id", EVENT_CONTEXT),
    at: requireNumber(row, "at", EVENT_CONTEXT),
    kind: requireString(row, "kind", EVENT_CONTEXT),
    actor: requireString(row, "actor", EVENT_CONTEXT),
    detail,
  };
}

/** How a plan ended, as its final report states it. */
export const PLAN_REPORT_OUTCOMES = ["completed", "blocked", "cancelled"] as const;
export type PlanReportOutcome = (typeof PLAN_REPORT_OUTCOMES)[number];

/** A plan's final report. */
export interface PlanReport {
  planId: string;
  markdown: string;
  outcome: PlanReportOutcome;
  createdAt: number;
}

/** Short, unguessable plan id (`plan_` + 10 hex chars). */
function newPlanId(): string {
  return `plan_${randomBytes(5).toString("hex")}`;
}

/** SQLite-backed plan store in the workspace database. */
export class PlanStore {
  private db: Database | null = null;
  private owned = true;

  /**
   * @param dbPath - Workspace `queue.db`
   * @param options - `readonly` never creates the file or tables: a missing
   *   file or table reads as no plans, and writes throw
   */
  constructor(
    private readonly dbPath: string,
    private readonly options: { readonly?: boolean } = {},
  ) {}

  /**
   * A store on an open connection (for one transaction shared with the queue
   * store). Closing it leaves the connection to its owner.
   */
  static attach(db: Database): PlanStore {
    initPlanSchema(db);
    const store = new PlanStore("");
    store.db = db;
    store.owned = false;
    return store;
  }

  private writeDb(): Database {
    if (this.options.readonly) throw new Error("PlanStore was opened readonly");
    if (this.db) return this.db;
    prepareQueueDbDirectory(this.dbPath);
    this.db = new Database(this.dbPath);
    configureSqliteConnection(this.db);
    initPlanSchema(this.db);
    return this.db;
  }

  /** The connection to read from, or null when there is nothing to read. */
  private readDb(): Database | null {
    if (!this.options.readonly) return this.writeDb();
    if (this.db) return this.db;
    if (!existsSync(this.dbPath)) return null;
    const db = new Database(this.dbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    const table = db.query("SELECT 1 FROM sqlite_master WHERE name = 'plans'").get();
    if (!table) {
      db.close();
      return null;
    }
    this.db = db;
    return db;
  }

  /**
   * Run `read` in one read transaction, so everything it reads from this store
   * sees the same database state while another process keeps writing.
   */
  snapshot<T>(read: () => T): T {
    const db = this.readDb();
    return db ? db.transaction(read)() : read();
  }

  /** Store a plan and its tasks as `draft`, with a `proposed` event. */
  create(input: NewPlan, now: number = Date.now()): Plan {
    const db = this.writeDb();
    const id = newPlanId();
    db.transaction(() => {
      db.run(
        `INSERT INTO plans (id, title, goal, contract, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`,
        [id, input.title, input.goal, input.contract, input.createdBy, now, now],
      );
      if (input.thread) setProposerThread(db, id, input.thread);
      input.tasks.forEach((task, position) => {
        db.run(
          `INSERT INTO plan_tasks
             (plan_id, local_id, position, title, brief, repo, depends_on, dependency_mode,
              harness, model, effort, review_policy)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            task.localId,
            position,
            task.title,
            task.brief,
            task.repo,
            JSON.stringify(task.dependsOn),
            task.dependencyMode ?? null,
            task.harness ?? null,
            task.model ?? null,
            task.effort ?? null,
            task.reviewPolicy ?? null,
          ],
        );
      });
      this.appendEvent(
        id,
        "proposed",
        input.createdBy,
        { tasks: input.tasks.length, warnings: input.warnings ?? [] },
        now,
      );
    })();
    const created = this.get(id);
    if (!created) throw new Error(`plan ${id} was not stored`);
    return created;
  }

  /** One plan, or null when the id is unknown. */
  get(id: string): Plan | null {
    const row = this.readDb()?.query("SELECT * FROM plans WHERE id = ?").get(id);
    return row ? parsePlanRow(row) : null;
  }

  /** Plans, newest first, optionally of one status. */
  list(status?: PlanStatus, limit = 50): Plan[] {
    const db = this.readDb();
    if (!db) return [];
    const rows = status
      ? db
          .query("SELECT * FROM plans WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?")
          .all(status, limit)
      : db.query("SELECT * FROM plans ORDER BY created_at DESC, id DESC LIMIT ?").all(limit);
    return rows.map(parsePlanRow);
  }

  /** A plan's tasks in proposal order. */
  tasks(planId: string): PlanTask[] {
    const rows = this.readDb()
      ?.query("SELECT * FROM plan_tasks WHERE plan_id = ? ORDER BY position")
      .all(planId);
    return (rows ?? []).map(parseTaskRow);
  }

  /** Ids of the plan whose task has this ad-hoc task key, if any. */
  planIdForTaskKey(taskKey: string): string | null {
    const row = this.readDb()
      ?.query("SELECT plan_id FROM plan_tasks WHERE task_key = ?")
      .get(taskKey) as { plan_id: string } | null | undefined;
    return row?.plan_id ?? null;
  }

  /** Pause state, counters, questions and triggers of plans. */
  supervision(): PlanSupervisionStore {
    return new PlanSupervisionStore(
      () => this.readDb(),
      () => this.writeDb(),
    );
  }

  /** Events of a plan after `afterId`, oldest first. */
  eventsAfter(planId: string, afterId: number, limit = 200): PlanEvent[] {
    const rows = this.readDb()
      ?.query("SELECT * FROM plan_events WHERE plan_id = ? AND id > ? ORDER BY id LIMIT ?")
      .all(planId, afterId, limit);
    return (rows ?? []).map(parseEventRow);
  }

  /**
   * How many events of `kind` a plan has, optionally only those whose detail
   * names `taskKey` (supervisor retries and turns are counted this way).
   */
  countEvents(planId: string, kind: string, taskKey?: string): number {
    const db = this.readDb();
    if (!db) return 0;
    const row = (
      taskKey === undefined
        ? db
            .query("SELECT COUNT(*) AS n FROM plan_events WHERE plan_id = ? AND kind = ?")
            .get(planId, kind)
        : db
            .query(
              `SELECT COUNT(*) AS n FROM plan_events
               WHERE plan_id = ? AND kind = ? AND json_extract(detail, '$.taskKey') = ?`,
            )
            .get(planId, kind, taskKey)
    ) as { n: number } | null;
    return row?.n ?? 0;
  }

  /** Append a task to an existing plan (the supervisor's fix-up tasks). */
  addTask(planId: string, task: NewPlanTask & { taskKey: string }): void {
    const db = this.writeDb();
    const next = db
      .query("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM plan_tasks WHERE plan_id = ?")
      .get(planId) as { position: number };
    db.run(
      `INSERT INTO plan_tasks
         (plan_id, local_id, position, title, brief, repo, depends_on, dependency_mode,
          harness, model, effort, review_policy, task_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        planId,
        task.localId,
        next.position,
        task.title,
        task.brief,
        task.repo,
        JSON.stringify(task.dependsOn),
        task.dependencyMode ?? null,
        task.harness ?? null,
        task.model ?? null,
        task.effort ?? null,
        task.reviewPolicy ?? null,
        task.taskKey,
      ],
    );
  }

  /** Replace a task's own brief (the contract is appended separately). */
  setBrief(planId: string, localId: string, brief: string): void {
    this.writeDb().run("UPDATE plan_tasks SET brief = ? WHERE plan_id = ? AND local_id = ?", [
      brief,
      planId,
      localId,
    ]);
  }

  /** Replace a task's dependencies. */
  setDependsOn(planId: string, localId: string, dependsOn: readonly string[]): void {
    this.writeDb().run("UPDATE plan_tasks SET depends_on = ? WHERE plan_id = ? AND local_id = ?", [
      JSON.stringify(dependsOn),
      planId,
      localId,
    ]);
  }

  /** Replace the plan's shared contract. */
  setContract(planId: string, contract: string, now: number = Date.now()): void {
    this.writeDb().run("UPDATE plans SET contract = ?, updated_at = ? WHERE id = ?", [
      contract,
      now,
      planId,
    ]);
  }

  /** The newest events of a plan, oldest first. */
  events(planId: string, limit = 50): PlanEvent[] {
    const rows = this.readDb()
      ?.query(
        `SELECT * FROM (SELECT * FROM plan_events WHERE plan_id = ? ORDER BY id DESC LIMIT ?)
         ORDER BY id`,
      )
      .all(planId, limit);
    return (rows ?? []).map(parseEventRow);
  }

  /** Every event of one kind, oldest first (conformance verdicts, for example). */
  eventsOfKind(planId: string, kind: string): PlanEvent[] {
    const rows = this.readDb()
      ?.query("SELECT * FROM plan_events WHERE plan_id = ? AND kind = ? ORDER BY id")
      .all(planId, kind);
    return (rows ?? []).map(parseEventRow);
  }

  /** The plan's final report, or null while there is none. */
  report(planId: string): PlanReport | null {
    const db = this.readDb();
    if (!db) return null;
    const table = db.query("SELECT 1 FROM sqlite_master WHERE name = 'plan_reports'").get();
    if (!table) return null;
    const row = db.query("SELECT * FROM plan_reports WHERE plan_id = ?").get(planId) as Record<
      string,
      unknown
    > | null;
    if (!row) return null;
    return {
      planId,
      markdown: String(row.markdown),
      outcome: requireEnum(PLAN_REPORT_OUTCOMES, row.outcome, "outcome", "plan_reports row"),
      createdAt: Number(row.created_at),
    };
  }

  /** Store the final report (once: a plan keeps its first report). Returns false when one exists. */
  setReport(
    planId: string,
    markdown: string,
    outcome: PlanReportOutcome,
    now: number = Date.now(),
  ): boolean {
    const result = this.writeDb().run(
      "INSERT OR IGNORE INTO plan_reports (plan_id, markdown, outcome, created_at) VALUES (?, ?, ?, ?)",
      [planId, markdown, outcome, now],
    );
    return result.changes > 0;
  }

  /** The first event of one kind (the `proposed` event holds the proposal's warnings). */
  firstEvent(planId: string, kind: string): PlanEvent | null {
    const row = this.readDb()
      ?.query("SELECT * FROM plan_events WHERE plan_id = ? AND kind = ? ORDER BY id LIMIT 1")
      .get(planId, kind);
    return row ? parseEventRow(row) : null;
  }

  /** Append to the plan's log. */
  appendEvent(
    planId: string,
    kind: string,
    actor: string,
    detail: Record<string, unknown> = {},
    now: number = Date.now(),
  ): void {
    this.writeDb().run(
      "INSERT INTO plan_events (plan_id, at, kind, actor, detail) VALUES (?, ?, ?, ?, ?)",
      [planId, now, kind, actor, JSON.stringify(detail)],
    );
  }

  /** Record the ad-hoc task a plan task became. */
  setTaskKey(planId: string, localId: string, taskKey: string): void {
    this.writeDb().run("UPDATE plan_tasks SET task_key = ? WHERE plan_id = ? AND local_id = ?", [
      taskKey,
      planId,
      localId,
    ]);
  }

  /**
   * Move a plan from one of `from` to `to`. Returns false when the plan was
   * not in any of those states (another caller got there first).
   */
  transition(
    planId: string,
    from: readonly PlanStatus[],
    to: PlanStatus,
    now: number = Date.now(),
  ): boolean {
    const result = this.writeDb().run(
      `UPDATE plans SET status = ?, updated_at = ?
       WHERE id = ? AND status IN (${from.map(() => "?").join(", ")})`,
      [to, now, planId, ...from],
    );
    return result.changes > 0;
  }

  close(): void {
    if (this.owned) this.db?.close();
    this.db = null;
  }
}

/** Event kind recorded when a plan's last task settles. */
export const PLAN_COMPLETED_EVENT = "completed";

/**
 * Mark every `active` plan `completed` whose tasks have all settled (`done`,
 * `failed`, or `cancelled`; a row the queue already pruned counts as settled),
 * recording a `completed` event with the outcome counts. The plan supervisor
 * calls this (and the final report hooks in via its `onPlanCompleted`); a plan
 * stays open while the supervisor owes it work: an open question, a pending
 * turn, or task events it has not handled yet.
 *
 * @returns Ids of the plans completed by this call
 */
export function completeSettledPlans(db: Database, now: number = Date.now()): string[] {
  const hasPlans = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'plans'");
  if (!hasPlans.get()) return [];
  const hasSupervision = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'plan_turns_running'")
    .get();
  if (!hasSupervision) initSupervisionSchema(db);
  // A plan stays open while the supervisor still owes it work: a question
  // waiting for a person, a turn not yet run, or task events not yet handled
  // (a failure it may retry, a dependency it must block).
  const settled = db
    .query(
      `SELECT p.id FROM plans p
       WHERE p.status = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM plan_tasks pt
           LEFT JOIN injected_tasks it ON it.task_key = pt.task_key
           WHERE pt.plan_id = p.id AND (pt.task_key IS NULL OR it.status IN ('pending', 'running'))
         )
         AND NOT EXISTS (
           SELECT 1 FROM plan_questions q WHERE q.plan_id = p.id AND q.status = 'open'
         )
         AND NOT EXISTS (
           SELECT 1 FROM plan_triggers t WHERE t.plan_id = p.id AND t.handled_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM plan_instructions i WHERE i.plan_id = p.id AND i.handled_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM plan_events e
           WHERE e.plan_id = p.id AND substr(e.kind, 1, 5) = 'task_'
             AND e.id > COALESCE((SELECT event_cursor FROM plan_supervisor s WHERE s.plan_id = p.id), 0)
         )`,
    )
    .all() as Array<{ id: string }>;
  const completed: string[] = [];
  for (const { id } of settled) {
    const changed = db.run(
      "UPDATE plans SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'active'",
      [now, id],
    ).changes;
    if (changed === 0) continue;
    const outcomes = db
      .query(
        `SELECT COALESCE(it.status, 'pruned') AS status, COUNT(*) AS count
         FROM plan_tasks pt LEFT JOIN injected_tasks it ON it.task_key = pt.task_key
         WHERE pt.plan_id = ? GROUP BY 1`,
      )
      .all(id) as Array<{ status: string; count: number }>;
    db.run(
      "INSERT INTO plan_events (plan_id, at, kind, actor, detail) VALUES (?, ?, ?, 'system', ?)",
      [
        id,
        now,
        PLAN_COMPLETED_EVENT,
        JSON.stringify(Object.fromEntries(outcomes.map((o) => [o.status, o.count]))),
      ],
    );
    completed.push(id);
  }
  return completed;
}
