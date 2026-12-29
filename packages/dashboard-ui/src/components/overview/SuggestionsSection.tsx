/**
 * "Suggestions" on the Overview: how many follow-ups from automation runs are
 * still open, and the first few of them, so work worth delegating is not missed.
 * A row opens its run; the inbox lists all of them with the actions.
 */

import type { MouseEvent } from "react";
import { ArrowRight } from "lucide-react";

import { requestSuggestionsFocus } from "@/components/overview/focus";
import { PANEL, Section } from "@/components/overview/OverviewPanel";
import { StatusPill } from "@/components/shared";
import type { OpenRunSuggestion, OpenSuggestionsResponse } from "@/lib/api-suggestions";
import { INBOX_HASH, runHash } from "@/lib/routes";
import { formatAge, formatTime } from "@/lib/utils";
import { KIND_LABELS } from "@/views/run-detail/Suggestions";

/** Rows the overview lists; the rest are only counted. */
export const OVERVIEW_SUGGESTIONS_LIMIT = 3;

/** Tasks first, as the ones that can be delegated; otherwise newest run first, as served. */
function preview(suggestions: readonly OpenRunSuggestion[]): OpenRunSuggestion[] {
  return [...suggestions]
    .sort((a, b) => Number(b.kind === "task") - Number(a.kind === "task"))
    .slice(0, OVERVIEW_SUGGESTIONS_LIMIT);
}

/** A click that opens the link in this tab, not a new tab or window. */
const staysHere = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/** Renders nothing while there are no open suggestions. */
export function SuggestionsBlock({
  list,
  now,
}: {
  list: OpenSuggestionsResponse | null;
  now: number;
}) {
  if (!list || list.suggestions.length === 0) return null;
  const rows = preview(list.suggestions);
  return (
    <Section
      id="overview-suggestions"
      title={`Suggestions · ${list.total}`}
      meta={
        <a
          href={INBOX_HASH}
          onClick={(event) => {
            if (staysHere(event)) requestSuggestionsFocus();
          }}
          className="ref-link inline-flex items-center gap-1"
        >
          {list.total > rows.length ? `View all ${list.total}` : "Open inbox"}
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </a>
      }
    >
      <ul
        aria-label="Open suggestions"
        data-slot="overview-suggestions"
        className={`${PANEL} divide-y divide-border`}
      >
        {rows.map((suggestion) => (
          <li key={`${suggestion.runId}/${suggestion.id}`}>
            <a
              href={runHash(suggestion.runId)}
              className="flex items-start gap-2.5 px-3 py-2.5 no-underline outline-none hover:bg-hover focus-visible:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
            >
              <span className="grid min-w-0 flex-1 gap-0.5">
                <span className="truncate text-[0.8125rem] font-medium text-foreground">
                  {suggestion.title}
                </span>
                <span className="flex min-w-0 items-center gap-2 text-xs text-subtle-foreground">
                  <span className="shrink-0 tabular">Run #{suggestion.runId}</span>
                  {suggestion.repo ? (
                    <span className="truncate font-mono">{suggestion.repo}</span>
                  ) : null}
                  <time
                    dateTime={new Date(suggestion.startedAt).toISOString()}
                    title={formatTime(suggestion.startedAt)}
                    className="shrink-0 tabular"
                  >
                    {formatAge(suggestion.startedAt, now)} ago
                  </time>
                </span>
              </span>
              <StatusPill
                tone={suggestion.kind === "task" ? "info" : "neutral"}
                className="shrink-0"
              >
                {KIND_LABELS[suggestion.kind]}
              </StatusPill>
            </a>
          </li>
        ))}
      </ul>
    </Section>
  );
}
