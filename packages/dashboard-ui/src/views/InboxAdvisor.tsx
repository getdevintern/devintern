/**
 * The advisor in the inbox: one row for all open warnings, linking to the
 * Overview's Advisor section. It is read from the findings, not stored as a
 * notification, so nothing is delivered to the desktop, Slack or webhooks.
 */

import { TriangleAlert } from "lucide-react";

import { requestAdvisorFocus } from "@/components/overview/focus";
import { StatusPill } from "@/components/shared";
import { usePoll } from "@/lib/api";
import { ADVISOR_CHANGED_EVENT, ADVISOR_POLL_MS, ADVISOR_URL } from "@/lib/api-advisor";
import type { AdvisorFinding, AdvisorResponse } from "@/lib/api-advisor";
import { formatAgo, formatTime } from "@/lib/utils";

/** Titles spelled out in the row; the rest are counted. */
const MAX_TITLES = 3;

/** Open findings worth an inbox row; `info` ones stay on the Overview. */
export function useAdvisorWarnings(): AdvisorFinding[] {
  const { data } = usePoll<AdvisorResponse>(ADVISOR_URL, ADVISOR_POLL_MS, {
    refreshOn: ADVISOR_CHANGED_EVENT,
  });
  return (data?.findings ?? []).filter(
    (finding) => finding.status === "open" && finding.severity === "warning",
  );
}

export function InboxAdvisorRow({
  findings,
  now,
}: {
  /** At least one open warning. */
  findings: readonly AdvisorFinding[];
  now: number;
}) {
  const newest = Math.max(...findings.map((finding) => finding.firstSeenAt));
  const hidden = findings.length - MAX_TITLES;
  return (
    <section aria-label="Advisor">
      <a
        href="#/"
        onClick={requestAdvisorFocus}
        data-slot="inbox-advisor"
        className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 rounded-lg border border-border bg-card px-4 py-3 hover:bg-raised"
      >
        <TriangleAlert className="mt-0.5 size-4 text-warning" aria-hidden="true" />
        <span className="grid min-w-0 gap-1.5">
          <span className="flex items-start justify-between gap-3">
            <span className="min-w-0 text-[0.8125rem] font-medium">
              {findings.length === 1
                ? "The advisor found a recurring problem"
                : `The advisor found ${findings.length} recurring problems`}
            </span>
            <StatusPill tone="warning" className="shrink-0">
              Advisor
            </StatusPill>
          </span>
          <span className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
            {findings
              .slice(0, MAX_TITLES)
              .map((finding) => finding.title)
              .join(" · ")}
            {hidden > 0 ? ` · ${hidden} more` : ""}
          </span>
          <time
            dateTime={new Date(newest).toISOString()}
            title={formatTime(newest)}
            className="tabular text-xs text-subtle-foreground"
          >
            {formatAgo(newest, now)}
          </time>
        </span>
      </a>
    </section>
  );
}
