/**
 * Run suggestions over HTTP: `GET /api/runs/:id/suggestions`, the open ones of
 * all runs (`GET /api/suggestions`), and the
 * Dismiss / Reopen actions (`POST /api/runs/:id/suggestions/:sid/dismiss|reopen`).
 * Delegating goes through `POST /api/tasks` (with `parentRunId` and
 * `suggestionId`), so a task is created and the suggestion marked in one request.
 */
import type { ApiResponse, DashboardData } from "./dashboard-api";
import {
  actOnRunSuggestion,
  getRunSuggestion,
  markSuggestionDelegated,
  readOpenSuggestions,
  readRunSuggestions,
  withWritableRunsDb,
} from "../state/run-suggestions";
import type { StoredRunSuggestion } from "../state/run-suggestions";
import type { InjectedTaskStore } from "../state/injected-tasks";

/** A run id path segment as a positive integer, or undefined. */
function parseRunId(raw: string): number | undefined {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 && String(id) === raw ? id : undefined;
}

/** `GET /api/runs/:id/suggestions`. */
export function handleRunSuggestions(data: DashboardData, idParam: string): ApiResponse {
  const id = parseRunId(idParam);
  if (id === undefined) return { status: 400, body: { error: "run id must be an integer" } };
  if (!data.getRunDetail(id)) return { status: 404, body: { error: `run ${id} not found` } };
  return { status: 200, body: { suggestions: readRunSuggestions(data.dbPath, id) } };
}

/** `GET /api/suggestions` (and `devintern worker suggestions`). */
export function handleOpenSuggestions(data: DashboardData): ApiResponse {
  return { status: 200, body: readOpenSuggestions(data.dbPath) };
}

/** Why a suggestion cannot be delegated now, as an HTTP response; null when it can. */
export function delegationConflict(
  dbPath: string,
  runId: number,
  suggestionId: string,
): ApiResponse | null {
  const current = readRunSuggestions(dbPath, runId).find((item) => item.id === suggestionId);
  if (!current) {
    return { status: 404, body: { error: `suggestion ${suggestionId} not found on run ${runId}` } };
  }
  if (current.kind !== "task") {
    return {
      status: 400,
      body: { error: `only task suggestions can be delegated (this one is a ${current.kind})` },
    };
  }
  if (current.status === "delegated") {
    return {
      status: 409,
      body: { error: `suggestion ${suggestionId} was already delegated as ${current.taskKey}` },
    };
  }
  if (current.status === "dismissed") {
    return {
      status: 409,
      body: { error: `suggestion ${suggestionId} is dismissed; reopen it first` },
    };
  }
  return null;
}

/**
 * `POST /api/runs/:id/suggestions/:sid/dismiss|reopen`.
 *
 * @param actor - Audit identity (`dashboard:<login>`)
 */
export function handleSuggestionStatus(
  data: DashboardData,
  idParam: string,
  suggestionId: string,
  action: "dismiss" | "reopen",
  actor: string,
): ApiResponse {
  const id = parseRunId(idParam);
  if (id === undefined) return { status: 400, body: { error: "run id must be an integer" } };
  if (!data.getRunDetail(id)) return { status: 404, body: { error: `run ${id} not found` } };
  try {
    const updated = withWritableRunsDb(data.dbPath, (db): StoredRunSuggestion | null =>
      getRunSuggestion(db, id, suggestionId)
        ? actOnRunSuggestion(db, id, suggestionId, {
            status: action === "dismiss" ? "dismissed" : "open",
            actor,
          })
        : null,
    );
    if (!updated) {
      return { status: 404, body: { error: `suggestion ${suggestionId} not found on run ${id}` } };
    }
    return { status: 200, body: { suggestion: updated } };
  } catch (error) {
    return { status: 409, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

const SUGGESTIONS_PATH = /^\/api\/runs\/([^/]+)\/suggestions(?:\/([^/]+)\/(dismiss|reopen))?$/;

/**
 * Route `GET /api/suggestions` and
 * `/api/runs/:id/suggestions[/:sid/dismiss|reopen]`; null for any other path, so
 * the caller keeps matching. GET lists, POST acts on one suggestion.
 */
export function routeRunSuggestions(
  data: DashboardData,
  method: "GET" | "POST",
  pathname: string,
  actor: string,
): ApiResponse | null {
  if (method === "GET" && pathname === "/api/suggestions") {
    return handleOpenSuggestions(data);
  }
  const match = pathname.match(SUGGESTIONS_PATH);
  if (!match) return null;
  const [, runId, suggestionId, action] = match;
  if (method === "GET") return suggestionId ? null : handleRunSuggestions(data, runId);
  if (!suggestionId) return null;
  return handleSuggestionStatus(
    data,
    runId,
    decodeURIComponent(suggestionId),
    action as "dismiss" | "reopen",
    actor,
  );
}

/** True when the suggestion was delegated as the still-active task that owns this key. */
export function isRetryOfDelegation(
  dbPath: string,
  store: Pick<InjectedTaskStore, "findActiveByIdempotencyKey">,
  runId: number,
  suggestionId: string,
  idempotencyKey: string,
): boolean {
  const current = readRunSuggestions(dbPath, runId).find((item) => item.id === suggestionId);
  if (current?.status !== "delegated" || !current.taskKey) return false;
  const active = store.findActiveByIdempotencyKey(idempotencyKey);
  return active?.taskKey === current.taskKey;
}

/** The parent run must exist and the suggestion must be delegable; null when both hold. */
export function checkLineage(
  data: DashboardData,
  parentRunId: number | undefined,
  suggestionId: string | undefined,
  idempotencyKey?: string,
): ApiResponse | null {
  if (parentRunId === undefined) return null;
  if (!data.getRunDetail(parentRunId)) {
    return { status: 404, body: { error: `run ${parentRunId} not found` } };
  }
  if (suggestionId === undefined) return null;
  // A retried request (same idempotency key, task still active) is not a conflict:
  // the enqueue deduplicates and the suggestion stays marked delegated.
  if (
    idempotencyKey !== undefined &&
    isRetryOfDelegation(
      data.dbPath,
      data.getInjectedTaskStore(),
      parentRunId,
      suggestionId,
      idempotencyKey,
    )
  ) {
    return null;
  }
  return delegationConflict(data.dbPath, parentRunId, suggestionId);
}

/** Mark the suggestion delegated; the task already exists, so a failure here is only logged. */
export function markDelegatedSuggestion(
  dbPath: string,
  ref: { runId: number; suggestionId: string; taskKey: string; actor: string },
  warn: (message: string) => void = console.warn,
): StoredRunSuggestion | undefined {
  const failed = `⚠️  Could not mark suggestion ${ref.suggestionId} delegated`;
  try {
    const marked = markSuggestionDelegated(dbPath, ref);
    if (!marked) warn(`${failed}: it no longer exists.`);
    return marked ?? undefined;
  } catch (error) {
    warn(`${failed}: ${(error as Error).message}`);
    return undefined;
  }
}
