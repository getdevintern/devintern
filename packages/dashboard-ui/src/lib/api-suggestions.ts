/** Run suggestions: the follow-ups an automation run's agent listed in its report. */

export type SuggestionKind = "task" | "config" | "note";
export type SuggestionStatus = "open" | "delegated" | "dismissed";

/** A follow-up the run's agent suggested in its final report. */
export interface RunSuggestion {
  runId: number;
  /** Stable per run: `<runId>-<index>`. */
  id: string;
  kind: SuggestionKind;
  title: string;
  body: string;
  repo?: string;
  status: SuggestionStatus;
  /** Task the suggestion was delegated as. */
  taskKey?: string;
  actedBy?: string;
  actedAt?: number;
}

/** An open suggestion with the automation and start time of its run. */
export interface OpenRunSuggestion extends RunSuggestion {
  automationId?: string;
  startedAt: number;
}

/** `GET /api/suggestions`: open suggestions of all runs, newest run first, capped. */
export interface OpenSuggestionsResponse {
  suggestions: OpenRunSuggestion[];
  /** All open suggestions, including those not returned. */
  total: number;
}

export const OPEN_SUGGESTIONS_URL = "/api/suggestions";

/** Dismiss or reopen a suggestion (`POST /api/runs/:id/suggestions/:sid/dismiss|reopen`). */
export async function setSuggestionStatus(
  runId: number,
  suggestionId: string,
  action: "dismiss" | "reopen",
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const response = await fetch(
      `/api/runs/${runId}/suggestions/${encodeURIComponent(suggestionId)}/${action}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    if (response.ok) return { ok: true };
    const body: unknown = await response.json().catch(() => null);
    const error =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : `HTTP ${response.status}`;
    return { ok: false, error };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}
