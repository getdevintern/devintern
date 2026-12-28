/**
 * Change detectors: the "detect" half of the worker's detect-then-evaluate
 * polling loop.
 *
 * A detector answers one cheap, cursor-based question per tick: did anything
 * change at the source since the cursor? It never decides whether a task is
 * ready — the acquirer re-runs the user's configured `--query` filter
 * (evaluate) and dedupes by `(task key, updated)`, so detectors stay small
 * and per-tracker query semantics are reused verbatim.
 *
 * Detectors register per tracker; `TRACKER_CAPABILITIES[tracker].poll` is
 * the rollout switch.
 */

import { readdirSync, statSync } from "fs";
import { join } from "path";

import { AsanaClient, TrelloClient } from "@devintern/task-trackers";

export interface DetectionResult {
  /** Whether anything changed since the cursor (always true on first run). */
  changed: boolean;
  /** New high-water mark to persist; null when the source is empty. */
  nextCursor: string | null;
}

export interface ChangeDetector {
  /** Source key used for cursor persistence (usually the tracker name). */
  source: string;
  /**
   * Cheap delta check against the tracker.
   *
   * @param cursor - Last persisted high-water mark, or null on first run
   */
  changesSince(cursor: string | null): Promise<DetectionResult>;
}

/**
 * Markdown tracker detector: scans `MARKDOWN_TASKS_DIR` file mtimes.
 * Zero-config demo path — a folder of markdown tasks needs no accounts.
 *
 * @param tasksDir - Directory containing `.md` task files
 */
export function createMarkdownChangeDetector(
  tasksDir: string,
  options: ChangeDetectorOptions = {},
): ChangeDetector {
  return {
    source: options.source ?? "markdown",
    async changesSince(cursor: string | null): Promise<DetectionResult> {
      let maxMtime = 0;
      let changed = false;
      const since = cursor === null ? null : Number(cursor);

      let names: string[];
      try {
        names = readdirSync(tasksDir).filter((name) => name.toLowerCase().endsWith(".md"));
      } catch {
        return { changed: false, nextCursor: cursor };
      }

      for (const name of names) {
        let mtime: number;
        try {
          mtime = statSync(join(tasksDir, name)).mtimeMs;
        } catch {
          continue; // deleted between readdir and stat
        }
        if (mtime > maxMtime) {
          maxMtime = mtime;
        }
        if (since === null || mtime > since) {
          changed = true;
        }
      }

      return {
        changed,
        nextCursor: maxMtime > 0 ? String(maxMtime) : cursor,
      };
    },
  };
}

/** Tracker search function injected into query-based detectors. */
export type SearchTasksFn = (query: string) => Promise<{ tasks: Array<{ key: string }> }>;

/**
 * Options shared by detector factories: an explicit env map (so several
 * detectors can run side by side with isolated credentials, e.g. one per
 * workspace team) and an optional cursor-source override.
 */
export interface ChangeDetectorOptions {
  /** Env providing tracker credentials; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * Cursor/dedupe source key; defaults to the tracker name. Multi-team
   * workspaces namespace it per team (`jira:platform`) so two boards of the
   * same tracker never share a cursor or dedupe bucket.
   */
  source?: string;
  /** Current poll interval in ms (a getter when the cadence can be reloaded); widens the look-back. */
  pollIntervalMs?: number | (() => number);
}

/**
 * Extra look-back applied to the persisted cursor before building a delta
 * query.
 *
 * Tracker search indexes update asynchronously: GitHub issue search, for
 * example, can lag a minute or more behind the REST API. A task created or
 * edited shortly before a tick may not be visible to that tick's delta query,
 * and because the next window starts at the previous detection time, the
 * change would be lost permanently. Looking back re-detects it; the acquirer's
 * `(key, updated)` dedupe keeps the extra window from running a task twice.
 * The same overlap absorbs cursor clock skew ahead of the tracker clock.
 */
export const DELTA_LOOKBACK_MS = 15 * 60_000;

/**
 * Look-back for one tick: never less than {@link DELTA_LOOKBACK_MS}, and at
 * least three poll intervals so a slow cadence still overlaps its own index lag.
 */
export function deltaLookbackMs(pollIntervalMs?: number): number {
  const interval =
    typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) ? pollIntervalMs : 0;
  return Math.max(DELTA_LOOKBACK_MS, 3 * interval);
}

function currentPollMs(options: ChangeDetectorOptions): number | undefined {
  const value = options.pollIntervalMs;
  return typeof value === "function" ? value() : value;
}

/**
 * Build a detector that runs one cheap tracker query per tick asking "did
 * anything change since the cursor?". The cursor is the detection start time
 * (epoch ms); the query window overlaps the previous one by
 * {@link DELTA_LOOKBACK_MS}, and the acquirer's `(key, updated)` dedupe absorbs
 * re-detections, so index lag, clock skew, or a crash mid-tick can delay work
 * but never drop it.
 *
 * @param source - Cursor source key (tracker name)
 * @param searchTasks - The tracker's `searchTasks`
 * @param buildDeltaQuery - Tracker-specific "changed since" query builder
 */
function createQueryChangeDetector(
  options: ChangeDetectorOptions,
  source: string,
  searchTasks: SearchTasksFn,
  buildDeltaQuery: (sinceEpochMs: number) => string,
): ChangeDetector {
  return {
    source: options.source ?? source,
    async changesSince(cursor: string | null): Promise<DetectionResult> {
      const now = Date.now();
      if (cursor === null) {
        // First run: drain the backlog (evaluate everything the query matches).
        return { changed: true, nextCursor: String(now) };
      }

      const since = Number(cursor);
      if (!Number.isFinite(since)) {
        return { changed: true, nextCursor: String(now) };
      }

      // Never step past an update the tracker index had not published yet:
      // re-query an overlapping window instead of exactly `since`.
      const { tasks } = await searchTasks(
        buildDeltaQuery(since - deltaLookbackMs(currentPollMs(options))),
      );
      return { changed: tasks.length > 0, nextCursor: String(now) };
    },
  };
}

/** Jira: relative JQL window (`updated >= "-Nm"`) avoids timezone pitfalls. */
export function createJiraChangeDetector(
  searchTasks: SearchTasksFn,
  options: ChangeDetectorOptions = {},
): ChangeDetector {
  return createQueryChangeDetector(options, "jira", searchTasks, (since) => {
    const minutes = Math.max(1, Math.ceil((Date.now() - since) / 60_000) + 1);
    return `updated >= "-${minutes}m"`;
  });
}

/** Linear: `IssueFilter` on `updatedAt` (UTC ISO). */
export function createLinearChangeDetector(
  searchTasks: SearchTasksFn,
  options: ChangeDetectorOptions = {},
): ChangeDetector {
  return createQueryChangeDetector(options, "linear", searchTasks, (since) =>
    JSON.stringify({ updatedAt: { gt: new Date(since).toISOString() } }),
  );
}

/** GitHub Issues: `updated:>=` search qualifier (auto-scoped to the repo). */
export function createGitHubChangeDetector(
  searchTasks: SearchTasksFn,
  options: ChangeDetectorOptions = {},
): ChangeDetector {
  return createQueryChangeDetector(options, "github", searchTasks, (since) => {
    const iso = new Date(since).toISOString().replace(/\.\d{3}Z$/, "Z");
    return `updated:>=${iso}`;
  });
}

/**
 * GitLab: `updated:>=` qualifier, translated by the client to the
 * `updated_after` list filter (auto-scoped to the project).
 */
export function createGitLabChangeDetector(
  searchTasks: SearchTasksFn,
  options: ChangeDetectorOptions = {},
): ChangeDetector {
  return createQueryChangeDetector(options, "gitlab", searchTasks, (since) => {
    const iso = new Date(since).toISOString().replace(/\.\d{3}Z$/, "Z");
    return `updated:>=${iso}`;
  });
}

/**
 * Azure DevOps: WIQL on `[System.ChangedDate]`. WIQL date literals are
 * day-precision by default, so the window is the cursor's calendar day (UTC);
 * within an active day this over-reports changes, which only costs an extra
 * evaluate query — dedupe keeps execution exactly-once.
 */
export function createAzureDevOpsChangeDetector(
  searchTasks: SearchTasksFn,
  options: ChangeDetectorOptions = {},
): ChangeDetector {
  return createQueryChangeDetector(options, "azure-devops", searchTasks, (since) => {
    const day = new Date(since).toISOString().slice(0, 10);
    return `SELECT [System.Id] FROM WorkItems WHERE [System.ChangedDate] >= '${day}'`;
  });
}

/** Longest gap between two searches inside a Trello rescan window. */
export const TRELLO_RESCAN_MAX_GAP_MS = 5 * 60_000;

/**
 * Parsed Trello poll cursor. While a rescan window is open it is persisted as
 * JSON; a quiet board keeps the bare action id.
 */
interface TrelloCursor {
  /** Newest board action seen; the feed's `since`. */
  actionId: string;
  /** Open rescan window: when new actions were last seen and last searched for. */
  window?: { openedAt: number; searchedAt: number };
}

/** Parse a persisted Trello cursor; null when it is unreadable. */
function parseTrelloCursor(cursor: string): TrelloCursor | null {
  if (!cursor.startsWith("{")) return { actionId: cursor };
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    return null;
  }
  const { actionId, openedAt, searchedAt } = parsed as Record<string, unknown>;
  if (typeof actionId !== "string") return null;
  if (typeof openedAt !== "number" || typeof searchedAt !== "number") return { actionId };
  return { actionId, window: { openedAt, searchedAt } };
}

function openWindowCursor(actionId: string, openedAt: number, searchedAt: number): string {
  return JSON.stringify({ actionId, openedAt, searchedAt });
}

/**
 * Trello: board actions feed. `since=<last action id>` returns only newer
 * actions (newest first) — a different API than card search, which is why
 * the acquirer re-evaluates the user's filter instead of composing queries.
 *
 * The feed reports an action once, but card search can list the card later.
 * New actions therefore open a rescan window of {@link deltaLookbackMs} in
 * which the search is repeated: on the next tick, then with a doubling gap up
 * to {@link TRELLO_RESCAN_MAX_GAP_MS}, and once more when the window ends. The
 * window lives in the cursor, so it survives restarts, and because the
 * acquirer keeps the cursor on a failed tick, a failed search stays owed.
 *
 * @param getBoardActions - `TrelloClient.getBoardActions` bound to the board
 */
export function createTrelloChangeDetector(
  getBoardActions: (since?: string) => Promise<Array<{ id: string }>>,
  options: ChangeDetectorOptions & { now?: () => number } = {},
): ChangeDetector {
  return {
    source: options.source ?? "trello",
    async changesSince(cursor: string | null): Promise<DetectionResult> {
      const saved = cursor === null ? null : parseTrelloCursor(cursor);
      const actions = await getBoardActions(saved?.actionId);
      const newestActionId = actions[0]?.id;
      const now = (options.now ?? Date.now)();

      // New actions (or a first run's backlog) start a fresh window.
      if (newestActionId !== undefined) {
        return { changed: true, nextCursor: openWindowCursor(newestActionId, now, now) };
      }
      // No usable cursor and nothing on the board: drain the backlog.
      if (!saved) return { changed: true, nextCursor: null };

      const { actionId, window } = saved;
      if (!window) return { changed: false, nextCursor: cursor };
      if (now - window.openedAt >= deltaLookbackMs(currentPollMs(options))) {
        // The last search; a bare id closes the window once it succeeds.
        return { changed: true, nextCursor: actionId };
      }
      const gap = Math.min(window.searchedAt - window.openedAt, TRELLO_RESCAN_MAX_GAP_MS);
      if (now - window.searchedAt < gap) return { changed: false, nextCursor: cursor };
      return { changed: true, nextCursor: openWindowCursor(actionId, window.openedAt, now) };
    },
  };
}

/**
 * Asana: Events API with opaque sync tokens. A 412 (first call or expired
 * token) yields a fresh token with an unknown gap — treated as changed so
 * the evaluate step drains anything missed.
 *
 * @param getEvents - `AsanaClient.getEvents` bound to the watched project
 */
export function createAsanaChangeDetector(
  getEvents: (
    syncToken?: string,
  ) => Promise<{ events: unknown[]; sync: string; fullSync: boolean }>,
  options: ChangeDetectorOptions = {},
): ChangeDetector {
  return {
    source: options.source ?? "asana",
    async changesSince(cursor: string | null): Promise<DetectionResult> {
      const page = await getEvents(cursor ?? undefined);
      const nextCursor = page.sync || cursor;

      if (cursor === null || page.fullSync) {
        return { changed: true, nextCursor };
      }
      return { changed: page.events.length > 0, nextCursor };
    },
  };
}

/**
 * Resolve the change detector for a tracker, or null when polling is not
 * implemented for it yet (or its environment is incomplete).
 *
 * @param trackerType - `TASK_TRACKER` value (e.g. `markdown`, `jira`)
 * @param searchTasks - The tracker's `searchTasks` (required by query-based detectors)
 * @param options - Explicit env map and/or namespaced source; defaults to
 *                  `process.env` and the bare tracker name.
 */
export function createChangeDetector(
  trackerType: string,
  searchTasks?: SearchTasksFn,
  options: ChangeDetectorOptions = {},
): ChangeDetector | null {
  const env = options.env ?? process.env;
  switch (trackerType.toLowerCase()) {
    case "markdown": {
      const tasksDir = env.MARKDOWN_TASKS_DIR;
      return tasksDir ? createMarkdownChangeDetector(tasksDir, options) : null;
    }
    case "jira":
      return searchTasks ? createJiraChangeDetector(searchTasks, options) : null;
    case "linear":
      return searchTasks ? createLinearChangeDetector(searchTasks, options) : null;
    case "github":
      return searchTasks ? createGitHubChangeDetector(searchTasks, options) : null;
    case "gitlab":
      return searchTasks ? createGitLabChangeDetector(searchTasks, options) : null;
    case "azure-devops":
      return searchTasks ? createAzureDevOpsChangeDetector(searchTasks, options) : null;
    case "trello": {
      const apiKey = env.TRELLO_API_KEY;
      const apiToken = env.TRELLO_API_TOKEN;
      const boardId = env.TRELLO_DEFAULT_BOARD_ID;
      if (!apiKey || !apiToken || !boardId) {
        return null; // board actions require TRELLO_DEFAULT_BOARD_ID
      }
      const client = new TrelloClient({ apiKey, apiToken });
      return createTrelloChangeDetector((since) => client.getBoardActions(boardId, { since }), {
        source: options.source ?? "trello",
        pollIntervalMs: options.pollIntervalMs,
      });
    }
    case "asana": {
      const apiToken = env.ASANA_API_TOKEN;
      const projectGid = env.ASANA_DEFAULT_PROJECT_GID;
      if (!apiToken || !projectGid) {
        return null; // events feed requires ASANA_DEFAULT_PROJECT_GID
      }
      const client = new AsanaClient({ apiToken });
      return createAsanaChangeDetector((sync) => client.getEvents(projectGid, sync), options);
    }
    default:
      return null;
  }
}
