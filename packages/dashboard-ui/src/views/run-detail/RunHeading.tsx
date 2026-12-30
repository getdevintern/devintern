import { PrStateLabel } from "@/components/PrStateLabel";
import { StatusBadge, StatusPill } from "@/components/shared";
import { TrialBadge } from "@/components/TrialBadge";
import { TicketKey } from "@/components/TicketKey";
import type { RunDetailResponse } from "@/lib/api";
import { automationHash } from "@/lib/routes";
import { succeededOutcome } from "@/lib/run-outcome";
import { runWorkLink } from "@/lib/run-work";
import { runTitle } from "./helpers";

/** What the run worked on, how it ended, the state of its PR, and its title. */
export function RunHeading({
  data,
  resumable,
}: {
  data: RunDetailResponse;
  /** Settled ad-hoc task whose branch still has work to continue. */
  resumable?: { reason: string };
}) {
  const { run, pr, addPack } = data;
  const work = runWorkLink(run);
  const rawTitle = runTitle(run) ?? pr?.title;
  // Automation runs title their prompt with the automation id, which the
  // heading already shows; don't print it twice.
  const title =
    rawTitle && rawTitle.toLowerCase() !== work.label.toLowerCase() ? rawTitle : undefined;
  const automationLink =
    // `addPack`: a trial of a pack that is not installed has no automation to open.
    run.automationId && work.label === run.automationId && !work.href && !addPack
      ? automationHash(run.automationId)
      : undefined;
  // The PR's state sits right after its number: in the heading, or in the label itself.
  const headedByPr = pr !== undefined && work.label === `PR #${pr.prNumber}`;
  return (
    <div className="min-w-0 flex-1 basis-52 sm:basis-80">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
          {/* Same label rule as the runs list; PR-affected runs link
              the PR they operate on. */}
          {automationLink ? (
            <a href={automationLink} className="ref-link" title="Open this automation">
              {work.label}
            </a>
          ) : (
            <TicketKey {...work} />
          )}
        </h2>
        {pr && headedByPr ? <PrStateLabel pr={pr} named={false} /> : null}
        {succeededOutcome(run)?.kind === "partial" ? (
          <StatusPill tone="warning">partly done</StatusPill>
        ) : (
          <StatusBadge status={run.status} />
        )}
        <TrialBadge run={run} />
        {pr && !headedByPr ? <PrStateLabel pr={pr} named /> : null}
        {resumable ? (
          <span title={resumable.reason}>
            <StatusPill tone="info">Resumable</StatusPill>
          </span>
        ) : null}
      </div>
      {title ? (
        <p className="mt-1.5 max-w-[72ch] text-[0.9375rem] text-muted-foreground">{title}</p>
      ) : null}
    </div>
  );
}
