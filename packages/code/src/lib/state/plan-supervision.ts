/**
 * Supervision state of an orchestrator plan, in the workspace `queue.db`:
 * whether it is paused, how far the supervisor has read its event log, how
 * many supervisor turns it has used, the open questions for a person, and the
 * triggers that ask for a supervisor turn.
 *
 * Rows are written through {@link PlanSupervisionStore}, reached with
 * `PlanStore.supervision()`; reads of a database that predates these tables
 * (or has no plans yet) see an empty state.
 */

import { Database } from "bun:sqlite";

import {
  optionalString,
  parseRowObject,
  requireEnum,
  requireNumber,
  requireString,
} from "./row-parse";

export const QUESTION_STATUSES = ["open", "answered"] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

/** A question the supervisor (or a rule) put to a person. */
export interface PlanQuestion {
  id: number;
  planId: string;
  /** Task the question is about, when it concerns one. */
  taskKey?: string;
  question: string;
  /** Suggested answers shown as buttons; free text is always allowed. */
  options: string[];
  status: QuestionStatus;
  answer?: string;
  askedBy: string;
  createdAt: number;
  answeredAt?: number;
  answeredBy?: string;
}

/** A request for a supervisor turn on one plan. */
export interface PlanTrigger {
  id: number;
  planId: string;
  /** `failure`, `blocked`, `partial`, `verify_rejected`, `escalated`, `answer`, … */
  kind: string;
  taskKey?: string;
  /** What the supervisor is told about it. */
  detail: string;
  createdAt: number;
}

/** Supervision counters of a plan. */
export interface PlanSupervisionState {
  paused: boolean;
  pausedBy?: string;
  /** Id of the last `plan_events` row the rules layer has handled. */
  eventCursor: number;
  /** Supervisor turns the plan has used. */
  turnCount: number;
}

/** Create the supervision tables. Safe to run concurrently and repeatedly. */
export function initSupervisionSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_supervisor (
      plan_id TEXT PRIMARY KEY,
      paused INTEGER NOT NULL DEFAULT 0,
      paused_by TEXT,
      event_cursor INTEGER NOT NULL DEFAULT 0,
      turn_count INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id TEXT NOT NULL,
      task_key TEXT,
      question TEXT NOT NULL,
      options TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open',
      answer TEXT,
      asked_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      answered_at INTEGER,
      answered_by TEXT
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_triggers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      task_key TEXT,
      detail TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      handled_at INTEGER
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_plan_questions_plan ON plan_questions(plan_id, status)");
  db.run("CREATE INDEX IF NOT EXISTS idx_plan_triggers_plan ON plan_triggers(plan_id, handled_at)");
}

const QUESTION_CONTEXT = "plan_questions row";
const TRIGGER_CONTEXT = "plan_triggers row";

function parseQuestionRow(value: unknown): PlanQuestion {
  const row = parseRowObject(value, QUESTION_CONTEXT);
  const taskKey = optionalString(row, "task_key", QUESTION_CONTEXT);
  const answer = optionalString(row, "answer", QUESTION_CONTEXT);
  const answeredBy = optionalString(row, "answered_by", QUESTION_CONTEXT);
  let options: string[] = [];
  try {
    const parsed: unknown = JSON.parse(requireString(row, "options", QUESTION_CONTEXT));
    if (Array.isArray(parsed)) options = parsed.filter((v): v is string => typeof v === "string");
  } catch {
    // Malformed options read as free text only.
  }
  return {
    id: requireNumber(row, "id", QUESTION_CONTEXT),
    planId: requireString(row, "plan_id", QUESTION_CONTEXT),
    ...(taskKey ? { taskKey } : {}),
    question: requireString(row, "question", QUESTION_CONTEXT),
    options,
    status: requireEnum(QUESTION_STATUSES, row.status, "status", QUESTION_CONTEXT),
    ...(answer !== undefined ? { answer } : {}),
    askedBy: requireString(row, "asked_by", QUESTION_CONTEXT),
    createdAt: requireNumber(row, "created_at", QUESTION_CONTEXT),
    ...(typeof row.answered_at === "number" ? { answeredAt: row.answered_at } : {}),
    ...(answeredBy ? { answeredBy } : {}),
  };
}

function parseTriggerRow(value: unknown): PlanTrigger {
  const row = parseRowObject(value, TRIGGER_CONTEXT);
  const taskKey = optionalString(row, "task_key", TRIGGER_CONTEXT);
  return {
    id: requireNumber(row, "id", TRIGGER_CONTEXT),
    planId: requireString(row, "plan_id", TRIGGER_CONTEXT),
    kind: requireString(row, "kind", TRIGGER_CONTEXT),
    ...(taskKey ? { taskKey } : {}),
    detail: requireString(row, "detail", TRIGGER_CONTEXT),
    createdAt: requireNumber(row, "created_at", TRIGGER_CONTEXT),
  };
}

const EMPTY_STATE: PlanSupervisionState = { paused: false, eventCursor: 0, turnCount: 0 };

/** Reads and writes the supervision tables of the plan store's database. */
export class PlanSupervisionStore {
  /**
   * @param read - The connection to read from, or null when there is nothing to read
   * @param write - The connection to write to (creates the tables)
   */
  constructor(
    private readonly read: () => Database | null,
    private readonly write: () => Database,
  ) {}

  /** The reading connection when the supervision tables exist. */
  private readable(): Database | null {
    const db = this.read();
    if (!db) return null;
    const table = db.query("SELECT 1 FROM sqlite_master WHERE name = 'plan_supervisor'").get();
    return table ? db : null;
  }

  /** Counters of a plan; defaults for one that was never supervised. */
  state(planId: string): PlanSupervisionState {
    const row = this.readable()
      ?.query("SELECT * FROM plan_supervisor WHERE plan_id = ?")
      .get(planId) as Record<string, unknown> | null | undefined;
    if (!row) return { ...EMPTY_STATE };
    const pausedBy = typeof row.paused_by === "string" ? row.paused_by : undefined;
    return {
      paused: row.paused === 1,
      ...(pausedBy ? { pausedBy } : {}),
      eventCursor: Number(row.event_cursor ?? 0),
      turnCount: Number(row.turn_count ?? 0),
    };
  }

  private ensureRow(db: Database, planId: string): void {
    db.run("INSERT OR IGNORE INTO plan_supervisor (plan_id) VALUES (?)", [planId]);
  }

  /** Pause or resume a plan. Returns false when it was already in that state. */
  setPaused(planId: string, paused: boolean, actor: string): boolean {
    const db = this.write();
    this.ensureRow(db, planId);
    const result = db.run(
      "UPDATE plan_supervisor SET paused = ?, paused_by = ? WHERE plan_id = ? AND paused != ?",
      [paused ? 1 : 0, paused ? actor : null, planId, paused ? 1 : 0],
    );
    return result.changes > 0;
  }

  /** Move the rules layer's read position forward. */
  setEventCursor(planId: string, eventId: number): void {
    const db = this.write();
    this.ensureRow(db, planId);
    db.run("UPDATE plan_supervisor SET event_cursor = MAX(event_cursor, ?) WHERE plan_id = ?", [
      eventId,
      planId,
    ]);
  }

  /** Count one supervisor turn against the plan (`-1` refunds one); returns the new total. */
  incrementTurns(planId: string, delta = 1): number {
    const db = this.write();
    this.ensureRow(db, planId);
    db.run("UPDATE plan_supervisor SET turn_count = MAX(0, turn_count + ?) WHERE plan_id = ?", [
      delta,
      planId,
    ]);
    return this.state(planId).turnCount;
  }

  /**
   * Record a question. An open question with the same text about the same task
   * is returned instead of a duplicate (events repeat; a person should not).
   *
   * @returns The question and whether it is new
   */
  addQuestion(
    input: {
      planId: string;
      taskKey?: string;
      question: string;
      options?: readonly string[];
      askedBy: string;
    },
    now: number = Date.now(),
  ): { question: PlanQuestion; created: boolean } {
    const db = this.write();
    const existing = db
      .query(
        `SELECT * FROM plan_questions
         WHERE plan_id = ? AND status = 'open' AND question = ? AND COALESCE(task_key, '') = ?`,
      )
      .get(input.planId, input.question, input.taskKey ?? "");
    if (existing) return { question: parseQuestionRow(existing), created: false };
    const row = db
      .query(
        `INSERT INTO plan_questions (plan_id, task_key, question, options, asked_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        input.planId,
        input.taskKey ?? null,
        input.question,
        JSON.stringify(input.options ?? []),
        input.askedBy,
        now,
      );
    return { question: parseQuestionRow(row), created: true };
  }

  getQuestion(id: number): PlanQuestion | null {
    const row = this.readable()?.query("SELECT * FROM plan_questions WHERE id = ?").get(id);
    return row ? parseQuestionRow(row) : null;
  }

  /** A plan's questions, oldest first; optionally only one status. */
  questions(planId: string, status?: QuestionStatus): PlanQuestion[] {
    const db = this.readable();
    if (!db) return [];
    const rows = status
      ? db
          .query("SELECT * FROM plan_questions WHERE plan_id = ? AND status = ? ORDER BY id")
          .all(planId, status)
      : db.query("SELECT * FROM plan_questions WHERE plan_id = ? ORDER BY id").all(planId);
    return rows.map(parseQuestionRow);
  }

  /**
   * Answer an open question and ask for a supervisor turn that carries the
   * answer. Returns null when the question is unknown or already answered.
   */
  answerQuestion(
    id: number,
    answer: string,
    actor: string,
    now: number = Date.now(),
  ): PlanQuestion | null {
    const db = this.write();
    return db.transaction(() => {
      const row = db
        .query(
          `UPDATE plan_questions SET status = 'answered', answer = ?, answered_by = ?, answered_at = ?
           WHERE id = ? AND status = 'open' RETURNING *`,
        )
        .get(answer, actor, now, id);
      if (!row) return null;
      const question = parseQuestionRow(row);
      db.run(
        `INSERT INTO plan_triggers (plan_id, kind, task_key, detail, created_at)
         VALUES (?, 'answer', ?, ?, ?)`,
        [
          question.planId,
          question.taskKey ?? null,
          `The person answered your question "${question.question}": ${answer}`,
          now,
        ],
      );
      return question;
    })();
  }

  /** Ask for a supervisor turn. An identical unhandled trigger is not repeated. */
  addTrigger(
    input: { planId: string; kind: string; taskKey?: string; detail: string },
    now: number = Date.now(),
  ): void {
    const db = this.write();
    const existing = db
      .query(
        `SELECT 1 FROM plan_triggers
         WHERE plan_id = ? AND kind = ? AND COALESCE(task_key, '') = ? AND detail = ?
           AND handled_at IS NULL`,
      )
      .get(input.planId, input.kind, input.taskKey ?? "", input.detail);
    if (existing) return;
    db.run(
      `INSERT INTO plan_triggers (plan_id, kind, task_key, detail, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [input.planId, input.kind, input.taskKey ?? null, input.detail, now],
    );
  }

  /**
   * Close the open questions a rule asked about a task that has since moved on
   * (it was retried or resumed), without asking the supervisor to react.
   *
   * @returns The questions closed
   */
  closeRuleQuestions(
    planId: string,
    taskKey: string,
    note: string,
    now: number = Date.now(),
  ): PlanQuestion[] {
    const rows = this.write()
      .query(
        `UPDATE plan_questions
         SET status = 'answered', answer = ?, answered_by = 'system', answered_at = ?
         WHERE plan_id = ? AND task_key = ? AND status = 'open' AND asked_by = 'rules'
         RETURNING *`,
      )
      .all(note, now, planId, taskKey);
    return rows.map(parseQuestionRow);
  }

  /** Unhandled triggers of a plan, oldest first. */
  pendingTriggers(planId: string): PlanTrigger[] {
    const rows = this.readable()
      ?.query("SELECT * FROM plan_triggers WHERE plan_id = ? AND handled_at IS NULL ORDER BY id")
      .all(planId);
    return (rows ?? []).map(parseTriggerRow);
  }

  /** Mark triggers handled by a turn (or dropped by a cap). */
  markTriggersHandled(ids: readonly number[], now: number = Date.now()): void {
    if (ids.length === 0) return;
    this.write().run(
      `UPDATE plan_triggers SET handled_at = ? WHERE id IN (${ids.map(() => "?").join(", ")})`,
      [now, ...ids],
    );
  }
}
