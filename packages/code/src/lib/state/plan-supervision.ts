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
import { addColumn } from "./sqlite";

export const QUESTION_STATUSES = ["open", "answered"] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

/**
 * Prefix of `answered_by` on a question a person dismissed: it is closed like
 * an answered one, but nobody answered it. The rest is the actor.
 */
const DISMISSED_BY_PREFIX = "dismissed:";

/** Whether a person closed the question without answering it. */
export function isDismissedQuestion(question: Pick<PlanQuestion, "answeredBy">): boolean {
  return question.answeredBy?.startsWith(DISMISSED_BY_PREFIX) ?? false;
}

/** Who dismissed the question, or undefined when it was not dismissed. */
export function dismissedBy(question: Pick<PlanQuestion, "answeredBy">): string | undefined {
  return isDismissedQuestion(question)
    ? question.answeredBy?.slice(DISMISSED_BY_PREFIX.length)
    : undefined;
}

/** The offered answer the supervisor proposes. Advice only: nothing answers with it by itself. */
export interface QuestionRecommendation {
  /** One of the question's options, word for word. */
  option: string;
  reason?: string;
}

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
  /**
   * Set when a plain acceptance may close the question without a turn (review
   * gaps, a turn that changed nothing); `option` is the offered answer that
   * accepts.
   */
  acceptance?: { option?: string };
  /** Absent on questions DevIntern raises itself and on ones stored before it existed. */
  recommendation?: QuestionRecommendation;
}

/** Why a finished task's pull request is reviewed again. */
export type PlanRecheck =
  | { cause: "contract_amended" }
  /** `followUp` is the localId of the supervisor-added task that finished. */
  | { cause: "follow_up_finished"; followUp: string };

/** A request for a supervisor turn on one plan. */
export interface PlanTrigger {
  id: number;
  planId: string;
  /** `failure`, `blocked`, `partial`, `verify_rejected`, `escalated`, `answer`, … */
  kind: string;
  taskKey?: string;
  /** What the supervisor is told about it. */
  detail: string;
  /** Set on a conformance review that repeats an earlier one. */
  recheck?: PlanRecheck;
  /** localIds of the two tasks a paired interface review (or its mismatch) is about. */
  pair?: [string, string];
  createdAt: number;
}

/** An instruction a person (or an agent for them) gave a plan's supervisor. */
export interface PlanInstruction {
  id: number;
  planId: string;
  /** Who gave it: a dashboard actor, or `mcp`. */
  actor: string;
  message: string;
  createdAt: number;
  /** Set once a turn handled it (or a cap turned it into a question). */
  handledAt?: number;
  /** What the supervisor answered: its summary, or why it did not act. */
  reply?: string;
}

/** A supervisor turn in progress on a plan. */
export interface PlanTurnInProgress {
  planId: string;
  startedAt: number;
  /** What the turn is about (a task and trigger, an instruction). */
  label: string;
}

/** Supervision counters of a plan. */
export interface PlanSupervisionState {
  paused: boolean;
  pausedBy?: string;
  /** Id of the last `plan_events` row the rules layer has handled. */
  eventCursor: number;
  /** Supervisor turns the plan has run. */
  turnCount: number;
  /** How many of them a person started; those are not charged to the turn cap. */
  personTurnCount: number;
}

/** Create the supervision tables. Safe to run concurrently and repeatedly. */
export function initSupervisionSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_supervisor (
      plan_id TEXT PRIMARY KEY,
      paused INTEGER NOT NULL DEFAULT 0,
      paused_by TEXT,
      event_cursor INTEGER NOT NULL DEFAULT 0,
      turn_count INTEGER NOT NULL DEFAULT 0,
      person_turn_count INTEGER NOT NULL DEFAULT 0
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
      answered_by TEXT,
      acceptable INTEGER NOT NULL DEFAULT 0,
      accept_option TEXT,
      recommended_option TEXT,
      recommendation_reason TEXT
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
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_instructions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      handled_at INTEGER,
      reply TEXT
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_turns_running (
      plan_id TEXT PRIMARY KEY,
      started_at INTEGER NOT NULL,
      label TEXT NOT NULL
    )
  `);
  addColumn(db, "plan_supervisor", "person_turn_count INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "plan_questions", "acceptable INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "plan_questions", "accept_option TEXT");
  addColumn(db, "plan_questions", "recommended_option TEXT");
  addColumn(db, "plan_questions", "recommendation_reason TEXT");
  addColumn(db, "plan_questions", "close_after_event INTEGER");
  addColumn(db, "plan_questions", "keep_open_starts INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "plan_questions", "blocks_dependents INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "plan_triggers", "recheck TEXT");
  addColumn(db, "plan_triggers", "pair TEXT");
  addColumn(db, "plan_triggers", "claimed_at INTEGER");
  db.run("CREATE INDEX IF NOT EXISTS idx_plan_instructions_plan ON plan_instructions(plan_id, id)");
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
  const acceptOption = optionalString(row, "accept_option", QUESTION_CONTEXT);
  const recommended = optionalString(row, "recommended_option", QUESTION_CONTEXT);
  const recommendationReason = optionalString(row, "recommendation_reason", QUESTION_CONTEXT);
  return {
    ...(row.acceptable === 1 ? { acceptance: acceptOption ? { option: acceptOption } : {} } : {}),
    id: requireNumber(row, "id", QUESTION_CONTEXT),
    planId: requireString(row, "plan_id", QUESTION_CONTEXT),
    ...(taskKey ? { taskKey } : {}),
    question: requireString(row, "question", QUESTION_CONTEXT),
    options,
    ...(recommended
      ? {
          recommendation: {
            option: recommended,
            ...(recommendationReason ? { reason: recommendationReason } : {}),
          },
        }
      : {}),
    status: requireEnum(QUESTION_STATUSES, row.status, "status", QUESTION_CONTEXT),
    ...(answer !== undefined ? { answer } : {}),
    askedBy: requireString(row, "asked_by", QUESTION_CONTEXT),
    createdAt: requireNumber(row, "created_at", QUESTION_CONTEXT),
    ...(typeof row.answered_at === "number" ? { answeredAt: row.answered_at } : {}),
    ...(answeredBy ? { answeredBy } : {}),
  };
}

/** The stored `recheck` column; anything unreadable is a first review. */
function parseRecheck(value: unknown): PlanRecheck | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const { cause, followUp } = parseRowObject(JSON.parse(value), TRIGGER_CONTEXT);
    if (cause === "contract_amended") return { cause };
    if (cause === "follow_up_finished" && typeof followUp === "string") return { cause, followUp };
  } catch {
    return undefined;
  }
  return undefined;
}

/** The stored `pair` column; anything unreadable names no pair. */
function parsePairColumn(value: unknown): [string, string] | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
    const [a, b] = parsed as unknown[];
    return typeof a === "string" && typeof b === "string" ? [a, b] : undefined;
  } catch {
    return undefined;
  }
}

function parseTriggerRow(value: unknown): PlanTrigger {
  const row = parseRowObject(value, TRIGGER_CONTEXT);
  const taskKey = optionalString(row, "task_key", TRIGGER_CONTEXT);
  const recheck = parseRecheck(row.recheck);
  const pair = parsePairColumn(row.pair);
  return {
    ...(recheck ? { recheck } : {}),
    ...(pair ? { pair } : {}),
    id: requireNumber(row, "id", TRIGGER_CONTEXT),
    planId: requireString(row, "plan_id", TRIGGER_CONTEXT),
    kind: requireString(row, "kind", TRIGGER_CONTEXT),
    ...(taskKey ? { taskKey } : {}),
    detail: requireString(row, "detail", TRIGGER_CONTEXT),
    createdAt: requireNumber(row, "created_at", TRIGGER_CONTEXT),
  };
}

const INSTRUCTION_CONTEXT = "plan_instructions row";

function parseInstructionRow(value: unknown): PlanInstruction {
  const row = parseRowObject(value, INSTRUCTION_CONTEXT);
  const reply = optionalString(row, "reply", INSTRUCTION_CONTEXT);
  return {
    id: requireNumber(row, "id", INSTRUCTION_CONTEXT),
    planId: requireString(row, "plan_id", INSTRUCTION_CONTEXT),
    actor: requireString(row, "actor", INSTRUCTION_CONTEXT),
    message: requireString(row, "message", INSTRUCTION_CONTEXT),
    createdAt: requireNumber(row, "created_at", INSTRUCTION_CONTEXT),
    ...(typeof row.handled_at === "number" ? { handledAt: row.handled_at } : {}),
    ...(reply !== undefined ? { reply } : {}),
  };
}

const EMPTY_STATE: PlanSupervisionState = {
  paused: false,
  eventCursor: 0,
  turnCount: 0,
  personTurnCount: 0,
};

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

  /** The reading connection when `table` exists (a database may predate it). */
  private readable(table = "plan_supervisor"): Database | null {
    const db = this.read();
    if (!db) return null;
    return db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(table) ? db : null;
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
      personTurnCount: Number(row.person_turn_count ?? 0),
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

  /**
   * Count one supervisor turn of the plan (`delta: -1` refunds one), noting
   * whether a person started it; returns the new total.
   */
  incrementTurns(planId: string, delta = 1, byPerson = false): number {
    const db = this.write();
    this.ensureRow(db, planId);
    db.run(
      `UPDATE plan_supervisor SET turn_count = MAX(0, turn_count + ?),
         person_turn_count = MAX(0, person_turn_count + ?) WHERE plan_id = ?`,
      [delta, byPerson ? delta : 0, planId],
    );
    return this.state(planId).turnCount;
  }

  /**
   * Record a question. An open question with the same text about the same task
   * is returned instead of a duplicate (events repeat; a person should not).
   *
   * @param input - `closesAfter` limits {@link closeRuleQuestions} to task
   *   events recorded after this call; with `taskPending` the first start after
   *   it does not count either (the question is about that run).
   *   `blocksDependents` marks a question about the task's dependents being
   *   unable to start, for {@link closeDependentsQuestions}
   * @returns The question and whether it is new
   */
  addQuestion(
    input: {
      planId: string;
      taskKey?: string;
      question: string;
      options?: readonly string[];
      askedBy: string;
      acceptance?: PlanQuestion["acceptance"];
      recommendation?: QuestionRecommendation;
      closesAfter?: { taskPending: boolean };
      blocksDependents?: boolean;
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
    const question = existing ? parseQuestionRow(existing) : this.insertQuestion(db, input, now);
    // Also on a repeat: the person is asked again as of now.
    if (input.closesAfter) {
      db.run(
        `UPDATE plan_questions
         SET keep_open_starts = ?,
             close_after_event = (SELECT COALESCE(MAX(id), 0) FROM plan_events WHERE plan_id = ?)
         WHERE id = ?`,
        [input.closesAfter.taskPending ? 1 : 0, input.planId, question.id],
      );
    }
    return { question, created: !existing };
  }

  private insertQuestion(
    db: Database,
    input: Parameters<PlanSupervisionStore["addQuestion"]>[0],
    now: number,
  ): PlanQuestion {
    const row = db
      .query(
        `INSERT INTO plan_questions
           (plan_id, task_key, question, options, asked_by, created_at, acceptable, accept_option,
            recommended_option, recommendation_reason, blocks_dependents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        input.planId,
        input.taskKey ?? null,
        input.question,
        JSON.stringify(input.options ?? []),
        input.askedBy,
        now,
        input.acceptance ? 1 : 0,
        input.acceptance?.option ?? null,
        input.recommendation?.option ?? null,
        input.recommendation?.reason ?? null,
        input.blocksDependents ? 1 : 0,
      );
    return parseQuestionRow(row);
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
   * Answer an open question and, unless `turn` is false, ask for a supervisor
   * turn that carries the answer. Returns null when the question is unknown or
   * already answered.
   */
  answerQuestion(
    id: number,
    answer: string,
    actor: string,
    now: number = Date.now(),
    { turn = true }: { turn?: boolean } = {},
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
      if (!turn) return question;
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

  /**
   * Close an open question without answering it: no supervisor turn is asked
   * for. `answer` keeps the person's reason (empty without one). Returns null
   * when the question is unknown or no longer open.
   */
  dismissQuestion(
    id: number,
    reason: string,
    actor: string,
    now: number = Date.now(),
  ): PlanQuestion | null {
    const row = this.write()
      .query(
        `UPDATE plan_questions SET status = 'answered', answer = ?, answered_by = ?, answered_at = ?
         WHERE id = ? AND status = 'open' RETURNING *`,
      )
      .get(reason, `${DISMISSED_BY_PREFIX}${actor}`, now, id);
    return row ? parseQuestionRow(row) : null;
  }

  /**
   * Ask for a supervisor turn or a review. An identical trigger that no turn has
   * claimed yet is not repeated; next to a claimed one the new trigger is kept,
   * because it reports something the running turn did not see. With `replace`
   * the new one takes the place of any unhandled one, claimed or not.
   */
  addTrigger(
    input: {
      planId: string;
      kind: string;
      taskKey?: string;
      detail: string;
      recheck?: PlanRecheck;
      pair?: [string, string];
      replace?: boolean;
    },
    now: number = Date.now(),
  ): void {
    const db = this.write();
    const existing = db
      .query<{ id: number; claimed_at: number | null }, [string, string, string, string]>(
        `SELECT id, claimed_at FROM plan_triggers
         WHERE plan_id = ? AND kind = ? AND COALESCE(task_key, '') = ? AND detail = ?
           AND handled_at IS NULL`,
      )
      .all(input.planId, input.kind, input.taskKey ?? "", input.detail);
    if (!input.replace && existing.some((row) => row.claimed_at === null)) return;
    if (input.replace) {
      for (const { id } of existing) db.run("DELETE FROM plan_triggers WHERE id = ?", [id]);
    }
    db.run(
      `INSERT INTO plan_triggers (plan_id, kind, task_key, detail, recheck, pair, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        input.planId,
        input.kind,
        input.taskKey ?? null,
        input.detail,
        input.recheck ? JSON.stringify(input.recheck) : null,
        input.pair ? JSON.stringify(input.pair) : null,
        now,
      ],
    );
  }

  /**
   * Close the open questions a rule asked about a task that has since moved on
   * (it was retried or resumed, cancelled, superseded, or removed from the
   * plan), without asking the supervisor to react.
   *
   * @returns The questions closed
   */
  closeRuleQuestions(
    planId: string,
    taskKey: string,
    note: string,
    now: number = Date.now(),
    event?: { id: number; start: boolean },
  ): PlanQuestion[] {
    const db = this.write();
    const eventId = event?.id ?? null;
    const start = event?.start ? 1 : 0;
    return db.transaction(() => {
      const rows = db
        .query(
          `UPDATE plan_questions
           SET status = 'answered', answer = ?, answered_by = 'system', answered_at = ?
           WHERE plan_id = ? AND task_key = ? AND status = 'open' AND asked_by = 'rules'
             AND (? IS NULL OR close_after_event IS NULL OR close_after_event < ?)
             AND (? = 0 OR keep_open_starts = 0)
           RETURNING *`,
        )
        .all(note, now, planId, taskKey, eventId, eventId, start);
      if (event?.start) {
        // This was the run the question is about; the next start is a restart.
        db.run(
          `UPDATE plan_questions SET keep_open_starts = 0, close_after_event = ?
           WHERE plan_id = ? AND task_key = ? AND status = 'open' AND keep_open_starts = 1
             AND close_after_event < ?`,
          [event.id, planId, taskKey, event.id],
        );
      }
      return rows.map(parseQuestionRow);
    })();
  }

  /** Task keys with an open question about their dependents being unable to start. */
  tasksBlockingDependents(planId: string): string[] {
    const rows = this.write()
      .query<{ task_key: string }, [string]>(
        `SELECT DISTINCT task_key FROM plan_questions
         WHERE plan_id = ? AND status = 'open' AND blocks_dependents = 1 AND task_key IS NOT NULL`,
      )
      .all(planId);
    return rows.map((row) => row.task_key);
  }

  /**
   * Close the open questions about a task's dependents being unable to start:
   * they did start. Other questions about the task stay open.
   *
   * @returns The questions closed
   */
  closeDependentsQuestions(
    planId: string,
    taskKey: string,
    note: string,
    now: number = Date.now(),
  ): PlanQuestion[] {
    return this.write()
      .query(
        `UPDATE plan_questions
         SET status = 'answered', answer = ?, answered_by = 'system', answered_at = ?
         WHERE plan_id = ? AND task_key = ? AND status = 'open' AND blocks_dependents = 1
         RETURNING *`,
      )
      .all(note, now, planId, taskKey)
      .map(parseQuestionRow);
  }

  /** Unhandled triggers of a plan, oldest first. */
  pendingTriggers(planId: string): PlanTrigger[] {
    const rows = this.readable()
      ?.query("SELECT * FROM plan_triggers WHERE plan_id = ? AND handled_at IS NULL ORDER BY id")
      .all(planId);
    return (rows ?? []).map(parseTriggerRow);
  }

  /** Note that a running turn has taken these triggers; {@link clearTurnRunning} lets go. */
  claimTriggers(ids: readonly number[], now: number = Date.now()): void {
    if (ids.length === 0) return;
    this.write().run(
      `UPDATE plan_triggers SET claimed_at = ? WHERE id IN (${ids.map(() => "?").join(", ")})`,
      [now, ...ids],
    );
  }

  /** Mark triggers handled by a turn (or dropped by a cap). */
  markTriggersHandled(ids: readonly number[], now: number = Date.now()): void {
    if (ids.length === 0) return;
    this.write().run(
      `UPDATE plan_triggers SET handled_at = ? WHERE id IN (${ids.map(() => "?").join(", ")})`,
      [now, ...ids],
    );
  }
  /** Record an instruction for the supervisor; the next pass turns it into a turn. */
  addInstruction(
    input: { planId: string; actor: string; message: string },
    now: number = Date.now(),
  ): PlanInstruction {
    const row = this.write()
      .query(
        `INSERT INTO plan_instructions (plan_id, actor, message, created_at)
         VALUES (?, ?, ?, ?) RETURNING *`,
      )
      .get(input.planId, input.actor, input.message, now);
    return parseInstructionRow(row);
  }

  /** Instructions no turn has handled yet, oldest first. */
  pendingInstructions(planId: string): PlanInstruction[] {
    const rows = this.readable("plan_instructions")
      ?.query(
        "SELECT * FROM plan_instructions WHERE plan_id = ? AND handled_at IS NULL ORDER BY id",
      )
      .all(planId);
    return (rows ?? []).map(parseInstructionRow);
  }

  /** The newest instructions of a plan, oldest first. */
  instructions(planId: string, limit = 5): PlanInstruction[] {
    const rows = this.readable("plan_instructions")
      ?.query(
        `SELECT * FROM (SELECT * FROM plan_instructions WHERE plan_id = ? ORDER BY id DESC LIMIT ?)
         ORDER BY id`,
      )
      .all(planId, limit);
    return (rows ?? []).map(parseInstructionRow);
  }

  /** Mark instructions handled with the supervisor's reply. */
  settleInstructions(ids: readonly number[], reply: string, now: number = Date.now()): void {
    if (ids.length === 0) return;
    this.write().run(
      `UPDATE plan_instructions SET handled_at = ?, reply = ?
       WHERE handled_at IS NULL AND id IN (${ids.map(() => "?").join(", ")})`,
      [now, reply, ...ids],
    );
  }

  /** Note that a turn started on the plan. */
  markTurnRunning(planId: string, label: string, now: number = Date.now()): void {
    this.write().run(
      "INSERT OR REPLACE INTO plan_turns_running (plan_id, started_at, label) VALUES (?, ?, ?)",
      [planId, now, label],
    );
  }

  /**
   * Note that the plan's turn ended; without a plan id, that no turn runs
   * anywhere (worker start, also after a crash). Triggers the turn claimed but
   * did not handle are pending again, merged with identical newer ones.
   */
  clearTurnRunning(planId?: string): void {
    const db = this.write();
    const plan = planId ?? null;
    db.transaction(() => {
      db.run("DELETE FROM plan_turns_running WHERE ?1 IS NULL OR plan_id = ?1", [plan]);
      db.run(
        `DELETE FROM plan_triggers AS old
         WHERE (?1 IS NULL OR plan_id = ?1) AND claimed_at IS NOT NULL AND handled_at IS NULL
           AND EXISTS (
             SELECT 1 FROM plan_triggers newer
             WHERE newer.id > old.id AND newer.handled_at IS NULL AND newer.plan_id = old.plan_id
               AND newer.kind = old.kind AND newer.detail = old.detail
               AND COALESCE(newer.task_key, '') = COALESCE(old.task_key, '')
           )`,
        [plan],
      );
      db.run("UPDATE plan_triggers SET claimed_at = NULL WHERE ?1 IS NULL OR plan_id = ?1", [plan]);
    })();
  }

  /** The turn running on the plan, if any. */
  turnRunning(planId: string): PlanTurnInProgress | null {
    const row = this.readable("plan_turns_running")
      ?.query("SELECT * FROM plan_turns_running WHERE plan_id = ?")
      .get(planId) as Record<string, unknown> | null | undefined;
    if (!row) return null;
    return { planId, startedAt: Number(row.started_at), label: String(row.label) };
  }
}
