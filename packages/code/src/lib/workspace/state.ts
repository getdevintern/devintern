/**
 * Central workspace state.
 *
 * Fleet mode keeps all durable worker state in one SQLite database under the
 * workspace home (`~/.devintern/state/queue.db`). The existing stores are reused as-is — both
 * accept a `dbPath` — so cursors, dedupe, agent PRs, and run records share
 * one file across every repo the worker drives. `agent_prs` and `runs` are
 * already repo-keyed; cursor sources are namespaced strings (the fleet query
 * cursor is tracker-level by design: one query, one detector, one cursor).
 *
 * Routing skips are recorded here too: a task whose routing is ambiguous or
 * unmatched is never guessed at — it is skipped, recorded, and only retried
 * when the task changes again.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "fs";
import { dirname, join } from "path";

import { LockManager } from "../lock-manager";
import { parseEnvInteger } from "../config/env-integer";
import { configureSqliteConnection } from "../state/sqlite";
import { WebhookQueue } from "../state/webhook-queue";
import { WorkerState } from "../state/worker-state";
import { locksDir, resolveWorkspaceDir, workspaceDbPath } from "./paths";
import { assertStateDbWritable } from "../state/state-write-guard";

/** Reason a task was not routed to any repo. */
export type RoutingSkipReason = "ambiguous" | "unrouted";

export interface RoutingSkip {
  taskKey: string;
  reason: RoutingSkipReason;
  /** Repo names that matched (empty for `unrouted`). */
  candidates: string[];
  /** Team that acquired the task (multi-team workspaces; empty otherwise). */
  team?: string;
  /** Task `updated` stamp the skip was recorded at. */
  taskUpdated?: string;
  createdAt: number;
}

/** Open handles to the central workspace database. */
export interface WorkspaceState {
  workerState: WorkerState;
  queue: WebhookQueue;
  skips: RoutingSkipStore;
  dbPath: string;
  close(): void;
}

/**
 * Open (or create) the central workspace state database.
 *
 * @param workspaceDir - Workspace home (defaults to `~/.devintern`)
 * @returns Shared stores backed by `state/queue.db`.
 */
export function openWorkspaceState(workspaceDir: string = resolveWorkspaceDir()): WorkspaceState {
  const dbPath = workspaceDbPath(workspaceDir);
  const workerState = new WorkerState(dbPath);
  const queue = new WebhookQueue({
    dbPath,
    maxRetries: parseEnvInteger("WEBHOOK_MAX_RETRIES", 3, { min: 0 }),
  });
  const skips = new RoutingSkipStore(dbPath);
  return {
    workerState,
    queue,
    skips,
    dbPath,
    close() {
      workerState.close();
      queue.close();
      skips.close();
    },
  };
}

/**
 * Workspace-wide worker lock: one fleet daemon per workspace.
 *
 * @returns An unacquired {@link LockManager} for `<workspace>/.worker.lock`.
 */
export function createWorkspaceLock(workspaceDir: string = resolveWorkspaceDir()): LockManager {
  if (!existsSync(workspaceDir)) {
    mkdirSync(workspaceDir, { recursive: true });
  }
  return new LockManager(workspaceDir, ".worker.lock", { reclaimForeign: true });
}

/**
 * Per-repo run lock, serializing task runs within one repo while leaving
 * other repos free (parallel-across-repos stays safe to add later).
 *
 * @returns An unacquired {@link LockManager} for `<workspace>/locks/<repo>.run.lock`.
 */
export function createRepoRunLock(
  repoName: string,
  workspaceDir: string = resolveWorkspaceDir(),
): LockManager {
  const dir = locksDir(workspaceDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return new LockManager(dir, `${repoName}.run.lock`);
}

/**
 * SQLite-backed store for routing skips (ambiguous / unrouted tasks).
 */
export class RoutingSkipStore {
  private db: Database;

  constructor(dbPath: string) {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    assertStateDbWritable(dbPath);
    this.db = new Database(dbPath);
    configureSqliteConnection(this.db);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS routing_skips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_key TEXT NOT NULL,
        reason TEXT NOT NULL,
        candidates TEXT NOT NULL DEFAULT '[]',
        team TEXT NOT NULL DEFAULT '',
        task_updated TEXT,
        created_at INTEGER NOT NULL
      )
    `);
    // Workspaces created before multi-team support lack the team column.
    const columns = this.db.query("PRAGMA table_info(routing_skips)").all() as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === "team")) {
      this.db.run("ALTER TABLE routing_skips ADD COLUMN team TEXT NOT NULL DEFAULT ''");
    }
    this.db.run("CREATE INDEX IF NOT EXISTS idx_routing_skips_task ON routing_skips(task_key)");
  }

  /** Record a skipped task; keeps history so repeated skips stay visible. */
  record(skip: Omit<RoutingSkip, "createdAt">): void {
    this.db
      .query(
        `INSERT INTO routing_skips (task_key, reason, candidates, team, task_updated, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        skip.taskKey,
        skip.reason,
        JSON.stringify(skip.candidates),
        skip.team ?? "",
        skip.taskUpdated ?? null,
        Date.now(),
      );
  }

  /** List recorded skips, newest first. */
  list(limit = 100): RoutingSkip[] {
    const rows = this.db
      .query(
        `SELECT task_key, reason, candidates, team, task_updated, created_at
         FROM routing_skips ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      task_key: string;
      reason: string;
      candidates: string;
      team: string | null;
      task_updated: string | null;
      created_at: number;
    }>;
    return rows.map((row) => ({
      taskKey: row.task_key,
      reason: row.reason as RoutingSkipReason,
      candidates: JSON.parse(row.candidates) as string[],
      team: row.team || undefined,
      taskUpdated: row.task_updated ?? undefined,
      createdAt: row.created_at,
    }));
  }

  /** Latest skip for a task, or null. */
  latestFor(taskKey: string): RoutingSkip | null {
    const skips = this.list(1000).filter((skip) => skip.taskKey === taskKey);
    return skips[0] ?? null;
  }

  close(): void {
    this.db.close();
  }
}

/** Path helper re-export so callers need one import for state concerns. */
export { workspaceDbPath, locksDir };
export const workspaceLockPath = (workspaceDir: string = resolveWorkspaceDir()): string =>
  join(workspaceDir, ".worker.lock");
