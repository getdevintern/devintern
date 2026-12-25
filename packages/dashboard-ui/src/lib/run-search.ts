import type { RunRecord } from "@/lib/api";
import { runWorkLink } from "@/lib/run-work";
import { cleanTitle } from "@/lib/task-activity";

/** Longest search term `/api/runs` accepts. */
export const MAX_RUN_SEARCH_LENGTH = 200;

function contains(text: string | undefined, term: string): boolean {
  return text?.toLowerCase().includes(term.toLowerCase()) ?? false;
}

/** Titles come without `*`, `_` and backticks, so a term typed with them still matches. */
function titleContains(run: RunRecord, term: string): boolean {
  const plain = term.replace(/[*_`]/g, "").trim();
  return plain !== "" && contains(cleanTitle(run.taskTitle), plain);
}

function isPrNumber(run: RunRecord, term: string): boolean {
  const digits = /^#?(\d+)$/.exec(term)?.[1];
  return digits !== undefined && run.prNumber === Number(digits);
}

/** Whether a run matches a search term, by the server's rules (demo snapshots). */
export function runMatchesSearch(run: RunRecord, search: string): boolean {
  const term = search.trim();
  return (
    !term ||
    [run.taskKey, run.ticketKey, run.repo, run.automationId, run.branch].some((value) =>
      contains(value, term),
    ) ||
    titleContains(run, term) ||
    isPrNumber(run, term)
  );
}

/**
 * The matching value of a search result whose row does not show it otherwise
 * (`Branch feature/dev-7`), so every result explains itself. Undefined when
 * the row already shows the match.
 */
export function hiddenSearchMatch(run: RunRecord, search: string | undefined): string | undefined {
  const term = search?.trim();
  if (!term) return undefined;
  const shown = [runWorkLink(run).label, run.repo].some((value) => contains(value, term));
  if (shown || titleContains(run, term) || isPrNumber(run, term)) return undefined;
  const hidden: [string, string | undefined][] = [
    ["Ticket", run.ticketKey],
    ["Task", run.taskKey],
    ["Automation", run.automationId],
    ["Branch", run.branch],
  ];
  const match = hidden.find(([, value]) => contains(value, term));
  return match ? `${match[0]} ${match[1]}` : undefined;
}
