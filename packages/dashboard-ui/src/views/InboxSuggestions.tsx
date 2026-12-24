/**
 * "Suggestions" in the inbox: the open follow-ups of all automation runs. Each
 * row links to its run page, where they can be delegated or dismissed.
 */

import { NOTIFICATION_POLL_MS } from "@/components/notifications/NotificationBell";
import { StatusPill } from "@/components/shared";
import { usePoll } from "@/lib/api";
import { OPEN_SUGGESTIONS_URL } from "@/lib/api-suggestions";
import type { OpenSuggestionsResponse } from "@/lib/api-suggestions";
import { runHash } from "@/lib/routes";
import { formatAge, formatTime } from "@/lib/utils";
import { KIND_LABELS } from "@/views/run-detail/Suggestions";

/** Renders nothing while there are no open suggestions. */
export function InboxSuggestions({ now }: { now: number }) {
  const { data } = usePoll<OpenSuggestionsResponse>(OPEN_SUGGESTIONS_URL, NOTIFICATION_POLL_MS);
  if (!data || data.suggestions.length === 0) return null;
  const { suggestions, total } = data;
  const hidden = total - suggestions.length;
  return (
    <section aria-labelledby="inbox-suggestions-heading" className="grid min-w-0 gap-2">
      <h3 id="inbox-suggestions-heading" className="section-title">
        Suggestions ({total})
      </h3>
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
        {suggestions.map((suggestion) => (
          <li key={`${suggestion.runId}/${suggestion.id}`}>
            <a href={runHash(suggestion.runId)} className="grid gap-1.5 px-4 py-3 hover:bg-raised">
              <span className="flex items-start justify-between gap-3">
                <span className="min-w-0 text-[0.8125rem] font-medium [overflow-wrap:anywhere]">
                  {suggestion.title}
                </span>
                <StatusPill
                  tone={suggestion.kind === "task" ? "info" : "neutral"}
                  className="shrink-0"
                >
                  {KIND_LABELS[suggestion.kind]}
                </StatusPill>
              </span>
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs [overflow-wrap:anywhere] text-subtle-foreground">
                {suggestion.repo ? <span className="font-mono">{suggestion.repo}</span> : null}
                {suggestion.automationId ? <span>{suggestion.automationId}</span> : null}
                <time
                  dateTime={new Date(suggestion.startedAt).toISOString()}
                  title={formatTime(suggestion.startedAt)}
                  className="tabular"
                >
                  {formatAge(suggestion.startedAt, now)} ago
                </time>
              </span>
            </a>
          </li>
        ))}
      </ul>
      {hidden > 0 ? (
        <p className="text-xs text-subtle-foreground">
          {hidden} more open suggestion{hidden === 1 ? " is" : "s are"} not shown.
        </p>
      ) : null}
    </section>
  );
}
