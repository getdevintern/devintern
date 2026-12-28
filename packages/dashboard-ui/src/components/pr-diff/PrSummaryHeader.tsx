import { HostLink } from "@/components/pr-diff/HostLink";
import { StatusBadge } from "@/components/shared";
import type { AgentPrLatestRun, AgentPrSummary } from "@/lib/agent-prs";
import { splitAtPaths } from "@/lib/pr-diff";
import { runHash } from "@/lib/routes";
import type { PrDiffTarget } from "@/lib/routes";
import { formatRunOrigin } from "@/lib/run-origin";
import { outcomeReasonText } from "@/lib/run-outcome";
import { cn, formatAgo } from "@/lib/utils";
import { ICON_TONES, PANEL_ICONS, PANEL_TONES } from "@/views/run-detail/panel-tones";
import { PrStateLabel } from "@/views/run-detail/PullRequest";

interface PathLinks {
  /** Paths of the files in the diff; empty until it has loaded. */
  paths: readonly string[];
  onOpenPath: (path: string) => void;
}

/** The run's reason as plain text; exact paths of files in this diff open them. */
function Reason({ text, paths, onOpenPath }: PathLinks & { text: string }) {
  return (
    <p className="prd-reason">
      {splitAtPaths(text, paths).map(({ start, text: part, path }) =>
        path === undefined ? (
          <span key={start}>{part}</span>
        ) : (
          <button
            key={start}
            type="button"
            className="prd-reason-path"
            title="Open this file in the diff"
            onClick={() => onOpenPath(path)}
          >
            {part}
          </button>
        ),
      )}
    </p>
  );
}

/** The worker's latest run on the PR, worded as a hold when a person has to decide. */
function LatestActivity({
  run,
  state,
  ...links
}: PathLinks & { run: AgentPrLatestRun; state: AgentPrSummary["state"] }) {
  const held = state === "open" && run.origin === "auto_merge" && run.status === "escalated";
  const reason = outcomeReasonText(run);
  const tone = held ? "attention" : "neutral";
  const Icon = PANEL_ICONS[tone];
  return (
    <section
      aria-label="Latest worker activity"
      data-held={held ? "" : undefined}
      className={cn("prd-activity", PANEL_TONES[tone])}
    >
      <Icon className={cn("mt-[3px] size-4 shrink-0", ICON_TONES[tone])} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1.5">
        {held ? (
          <p className="text-sm font-semibold">
            Waiting for you: auto-merge left this pull request for a person to review and merge
          </p>
        ) : null}
        {reason ? <Reason text={reason} {...links} /> : null}
        <p className="prd-activity-meta">
          <span>{formatRunOrigin(run.origin)}</span>
          <StatusBadge status={run.status} />
          <span>{formatAgo(run.finishedAt ?? run.startedAt)}</span>
          <a href={runHash(run.id)} className="ref-link">
            View run #{run.id}
          </a>
        </p>
      </div>
    </section>
  );
}

/**
 * What the PR is about, whether it is still open, and the worker's latest
 * activity on it. Only the repository and number show until `summary` is known.
 */
export function PrSummaryHeader({
  target,
  summary,
  ...links
}: PathLinks & { target: PrDiffTarget; summary: AgentPrSummary | undefined }) {
  const name = (
    <>
      <span className="subtle-text">{target.repo}</span> #{target.number}
    </>
  );
  return (
    <header className="prd-header">
      {summary?.title ? <h2 className="prd-title">{summary.title}</h2> : null}
      <div className="prd-identity">
        {summary?.title ? (
          <p className="prd-name">{name}</p>
        ) : (
          <h2 className="section-title prd-name">{name}</h2>
        )}
        {summary ? (
          <>
            <PrStateLabel pr={{ state: summary.state, prNumber: target.number }} named={false} />
            {summary.mergedAt === undefined ? null : (
              <span className="muted-text">{formatAgo(summary.mergedAt)}</span>
            )}
            <HostLink href={summary.prUrl} />
          </>
        ) : null}
      </div>
      {summary?.latestRun ? (
        <LatestActivity run={summary.latestRun} state={summary.state} {...links} />
      ) : null}
    </header>
  );
}
