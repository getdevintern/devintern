/**
 * Linear agent sessions the worker owes an answer, in the shared `queue.db`.
 *
 * The worker records a session as soon as the delegation arrives. Whichever
 * run picks the issue up (the delegation itself, the poller, or a retry) finds
 * it here, reports into it, and settles it. Replies that cannot be applied yet
 * are queued next to it.
 */

import { Database } from "bun:sqlite";
import type { LinearAgentPlanStep } from "@devintern/task-trackers";

import { configureSqliteConnection } from "./sqlite";
import { prepareQueueDbDirectory, resolveQueueDbPath } from "./webhook-queue";

/**
 * Set on every worker-started task run: one retry can start several agents
 * (failover), so the run holds its deferral thought and the worker posts it once.
 */
export const WORKER_REPORTS_DEFERRAL_ENV = "DEVINTERN_WORKER_REPORTS_DEFERRAL";

/** `note` prefix once a session was told why its run is deferred. */
export const DEFERRAL_POSTED = "deferred:";
/** `note` prefix of a run's deferral thought that the worker still has to post. */
export const DEFERRAL_HELD = "held:";

/** The thought a task run left for the worker since the note was `before`. */
export function heldDeferral(
  note: string | undefined,
  before: string | undefined,
): string | undefined {
  if (note === before || !note?.startsWith(DEFERRAL_HELD)) return undefined;
  return note.slice(note.indexOf("\n") + 1);
}

export interface AgentSession {
  sessionId: string;
  taskKey: string;
  /** Workspace team name; empty for a workspace without teams. */
  team: string;
  /** `pending` until a run, a refusal, or a stop request answers it. */
  status: "pending" | "settled";
  /** Last progress note, so a retry loop does not repeat it. */
  note?: string;
  runId?: number;
  createdAt: number;
  context?: AgentSessionContext;
  /** The plan last written to the session; Linear replaces it as a whole. */
  plan?: LinearAgentPlanStep[];
}

/** What Linear sent with a new session for the coding agent, already bounded. */
export interface AgentSessionContext {
  /** Instructions the workspace and team admins configured for agents. */
  guidance?: string;
  /** Linear's rendering of the issue and its discussion. */
  promptContext?: string;
}

export interface AgentSessionPrompt {
  activityId: string;
  sessionId: string;
  taskKey: string;
  team: string;
  body: string;
  author?: string;
}

interface SessionRow {
  session_id: string;
  task_key: string;
  team: string;
  status: string;
  note: string | null;
  run_id: number | null;
  created_at: number;
  context: string | null;
  plan: string | null;
}

interface PromptRow {
  activity_id: string;
  session_id: string;
  task_key: string;
  team: string;
  body: string;
  author: string | null;
}

function toSession(row: SessionRow): AgentSession {
  return {
    sessionId: row.session_id,
    taskKey: row.task_key,
    team: row.team,
    status: row.status === "pending" ? "pending" : "settled",
    ...(row.note ? { note: row.note } : {}),
    ...(row.run_id === null ? {} : { runId: row.run_id }),
    createdAt: row.created_at,
    ...(row.context ? { context: JSON.parse(row.context) as AgentSessionContext } : {}),
    ...(row.plan ? { plan: JSON.parse(row.plan) as LinearAgentPlanStep[] } : {}),
  };
}

export class AgentSessionStore {
  private db: Database;

  constructor(dbPath: string = resolveQueueDbPath()) {
    prepareQueueDbDirectory(dbPath);
    this.db = new Database(dbPath, { create: true });
    configureSqliteConnection(this.db);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS agent_sessions (
        session_id TEXT PRIMARY KEY,
        task_key TEXT NOT NULL,
        team TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        note TEXT,
        run_id INTEGER,
        created_at INTEGER NOT NULL,
        context TEXT,
        plan TEXT
      )
    `);
    // Additive migration for databases created before these columns.
    const columns = this.db.query("PRAGMA table_info(agent_sessions)").all() as Array<{
      name: string;
    }>;
    for (const added of ["context", "plan"]) {
      if (!columns.some((column) => column.name === added)) {
        this.db.run(`ALTER TABLE agent_sessions ADD COLUMN ${added} TEXT`);
      }
    }
    // `body` is cleared once the reply is handled; the row stays for dedupe.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS agent_session_prompts (
        activity_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_key TEXT NOT NULL,
        team TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        author TEXT,
        note TEXT,
        done INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  /**
   * Record a delegated session. A newer session of the same issue replaces any
   * older pending one.
   *
   * @returns The ids of the replaced sessions, which the caller still has to
   *   close in Linear; `null` when the session was already recorded (a
   *   redelivery)
   */
  open(
    sessionId: string,
    taskKey: string,
    team: string,
    now: number = Date.now(),
    context?: AgentSessionContext,
  ): string[] | null {
    return this.db.transaction(() => {
      if (this.get(sessionId)) return null;
      const replaced = this.db
        .query(
          `UPDATE agent_sessions SET status = 'settled'
           WHERE task_key = ? AND team = ? AND status = 'pending'
           RETURNING session_id`,
        )
        .all(taskKey, team) as Array<Pick<SessionRow, "session_id">>;
      this.db.run(
        `INSERT INTO agent_sessions (session_id, task_key, team, created_at, context)
         VALUES (?, ?, ?, ?, ?)`,
        [sessionId, taskKey, team, now, context ? JSON.stringify(context) : null],
      );
      return replaced.map((row) => row.session_id);
    })();
  }

  get(sessionId: string): AgentSession | null {
    const row = this.db
      .query(`SELECT * FROM agent_sessions WHERE session_id = ?`)
      .get(sessionId) as SessionRow | null;
    return row ? toSession(row) : null;
  }

  /** The pending session a run of this task should report into. */
  pendingForTask(taskKey: string, team: string): AgentSession | null {
    const row = this.db
      .query(
        `SELECT * FROM agent_sessions
         WHERE task_key = ? AND team IN (?, '') AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(taskKey, team) as SessionRow | null;
    return row ? toSession(row) : null;
  }

  listPending(): AgentSession[] {
    const rows = this.db
      .query(`SELECT * FROM agent_sessions WHERE status = 'pending' ORDER BY created_at`)
      .all() as SessionRow[];
    return rows.map(toSession);
  }

  settle(sessionId: string): void {
    this.db.run(`UPDATE agent_sessions SET status = 'settled' WHERE session_id = ?`, [sessionId]);
  }

  setRun(sessionId: string, runId: number): void {
    this.db.run(`UPDATE agent_sessions SET run_id = ? WHERE session_id = ?`, [runId, sessionId]);
  }

  setPlan(sessionId: string, plan: LinearAgentPlanStep[]): void {
    this.db.run(`UPDATE agent_sessions SET plan = ? WHERE session_id = ?`, [
      JSON.stringify(plan),
      sessionId,
    ]);
  }

  /** @returns Whether the note differs from the last one (so it is worth posting). */
  note(sessionId: string, note: string): boolean {
    return (
      this.db.run(`UPDATE agent_sessions SET note = ? WHERE session_id = ? AND note IS NOT ?`, [
        note,
        sessionId,
        note,
      ]).changes > 0
    );
  }

  /** @returns `false` when the reply was already recorded. */
  queuePrompt(prompt: AgentSessionPrompt): boolean {
    return (
      this.db.run(
        `INSERT OR IGNORE INTO agent_session_prompts
         (activity_id, session_id, task_key, team, body, author) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          prompt.activityId,
          prompt.sessionId,
          prompt.taskKey,
          prompt.team,
          prompt.body,
          prompt.author ?? null,
        ],
      ).changes > 0
    );
  }

  listQueuedPrompts(): AgentSessionPrompt[] {
    const rows = this.db
      .query(`SELECT * FROM agent_session_prompts WHERE done = 0 ORDER BY rowid`)
      .all() as PromptRow[];
    return rows.map((row) => ({
      activityId: row.activity_id,
      sessionId: row.session_id,
      taskKey: row.task_key,
      team: row.team,
      body: row.body,
      ...(row.author ? { author: row.author } : {}),
    }));
  }

  /** Like {@link note}, for a queued reply. */
  notePrompt(activityId: string, note: string): boolean {
    return (
      this.db.run(
        `UPDATE agent_session_prompts SET note = ? WHERE activity_id = ? AND note IS NOT ?`,
        [note, activityId, note],
      ).changes > 0
    );
  }

  finishPrompt(activityId: string): void {
    this.db.run(`UPDATE agent_session_prompts SET done = 1, body = '' WHERE activity_id = ?`, [
      activityId,
    ]);
  }

  close(): void {
    this.db.close();
  }
}
