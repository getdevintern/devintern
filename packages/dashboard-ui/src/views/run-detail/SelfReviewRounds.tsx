import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { ReviewItemList } from "@/components/StageDetailFields";
import type { RunStageRecord, TaskArtifactFile } from "@/lib/api";
import { parseTaskArtifactContent } from "@/lib/parsers/runs";
import { Markdown, MarkdownText } from "@/lib/markdown";
import {
  roundArtifacts,
  roundsFromFeedbackArtifacts,
  roundsFromStageDetail,
  roundsFromSummaryArtifact,
} from "@/lib/self-review-rounds";
import type { RoundArtifacts, SelfReviewRound } from "@/lib/self-review-rounds";
import { shortSha } from "@/lib/sha";
import { cn } from "@/lib/utils";

async function artifactText(runId: number, id: string): Promise<string | null> {
  const response = await fetch(`/api/runs/${runId}/artifacts/${id}`);
  if (!response.ok) return null;
  const body = parseTaskArtifactContent(await response.json());
  return body.truncated ? null : body.content;
}

/**
 * Rebuild rounds for records without per-round detail: the loop summary first,
 * then the per-review feedback files when the summary is missing or unreadable.
 */
async function loadRoundsFromArtifacts(
  runId: number,
  source: RoundArtifacts,
): Promise<SelfReviewRound[] | undefined> {
  if (source.summaryId) {
    const fromSummary = roundsFromSummaryArtifact(await artifactText(runId, source.summaryId));
    if (fromSummary) return fromSummary;
  }
  const files = await Promise.all(
    source.feedback.map(async ({ iteration, id }) => ({
      iteration,
      content: await artifactText(runId, id),
    })),
  );
  return roundsFromFeedbackArtifacts(files);
}

/** Counts line for a round heading, e.g. `2 blocking · 5 findings · 2 sent to fix`. */
export function roundCounts(round: SelfReviewRound): string {
  const parts: string[] = [];
  if (round.blocking !== undefined) parts.push(`${round.blocking} blocking`);
  parts.push(`${round.total} ${round.total === 1 ? "finding" : "findings"}`);
  if (round.fixed !== undefined) parts.push(`${round.fixed} sent to fix`);
  if (leftOpen(round) && round.total > 0) parts.push("left open");
  return parts.join(" · ");
}

function verdict(round: SelfReviewRound): string | undefined {
  if (round.approved === undefined) return undefined;
  return round.approved ? "approved" : "changes requested";
}

/**
 * Findings of the last review were never fixed: the loop ended after it (on
 * approval with low/info notes, at the cap, or stopping early).
 */
export function leftOpen(round: SelfReviewRound): boolean {
  return round.final && round.fixed === undefined && !round.fixSummary;
}

/** An opened round: the reviewer's summary, its findings, and the fix report. */
export function RoundBody({ round }: { round: SelfReviewRound }) {
  const hidden = round.total - round.items.length;
  return (
    <div className="mt-1.5 mb-3 space-y-3 pl-7">
      {round.summary ? (
        <MarkdownText className="max-w-[72ch] text-[0.8125rem] leading-[1.55] text-foreground/90">
          {round.summary}
        </MarkdownText>
      ) : null}
      {round.items.length > 0 ? (
        <section>
          <h5 className="mb-1.5 text-xs font-medium text-muted-foreground">
            Findings
            {hidden > 0 ? (
              <span className="ml-1.5 text-subtle-foreground">
                showing {round.items.length} of {round.total}
              </span>
            ) : null}
          </h5>
          <ReviewItemList items={round.items} tag={leftOpen(round) ? "left open" : undefined} />
        </section>
      ) : null}
      {round.fixSummary ? (
        <section>
          <h5 className="mb-1.5 text-xs font-medium text-muted-foreground">Fix pass</h5>
          <Markdown>{round.fixSummary}</Markdown>
        </section>
      ) : null}
    </div>
  );
}

function RoundRow({ round }: { round: SelfReviewRound }) {
  const [open, setOpen] = useState(false);
  const label = verdict(round);
  return (
    <li>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[0.8125rem] hover:bg-hover"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="font-medium text-foreground">Round {round.iteration}</span>
        {label ? (
          <span className={cn(round.approved ? "text-success" : "text-muted-foreground")}>
            {label}
          </span>
        ) : null}
        <span
          className={cn(
            "tabular text-xs",
            (round.blocking ?? 0) > 0 ? "text-danger" : "text-muted-foreground",
          )}
        >
          {roundCounts(round)}
        </span>
        {round.commitSha ? (
          <code
            title={round.commitSha}
            className="ml-auto rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground"
          >
            {shortSha(round.commitSha)}
          </code>
        ) : null}
      </button>
      {open ? <RoundBody round={round} /> : null}
    </li>
  );
}

/** The list of rounds, each collapsed until opened. */
export function RoundList({ rounds }: { rounds: SelfReviewRound[] }) {
  return (
    <section>
      <h4 className="mb-1 text-xs font-medium text-muted-foreground">
        Rounds<span className="tabular ml-1.5 text-subtle-foreground">{rounds.length}</span>
      </h4>
      <ol className="-mx-2">
        {rounds.map((round) => (
          <RoundRow key={round.iteration} round={round} />
        ))}
      </ol>
    </section>
  );
}

/**
 * Each self-review round with its counts, findings, and fix report. Reads the
 * stage detail; older records fall back to the run's review artifacts, loaded
 * when the stage is expanded.
 */
export function SelfReviewRounds({
  stage,
  runId,
  artifacts,
}: {
  stage: RunStageRecord;
  runId: number;
  artifacts: TaskArtifactFile[];
}) {
  const recorded = roundsFromStageDetail(stage.detail);
  const [loaded, setLoaded] = useState<SelfReviewRound[] | undefined>(undefined);
  // A string, so a refreshed artifact list with the same files does not refetch.
  const source = recorded === undefined ? roundArtifacts(artifacts) : undefined;
  const sourceKey = source ? JSON.stringify(source) : "";

  useEffect(() => {
    if (!sourceKey) return;
    let cancelled = false;
    loadRoundsFromArtifacts(runId, JSON.parse(sourceKey) as RoundArtifacts)
      .then((rounds) => {
        if (!cancelled) setLoaded(rounds);
      })
      .catch(() => {
        // Rounds are supplementary; the stage still shows its final feedback.
      });
    return () => {
      cancelled = true;
    };
  }, [sourceKey, runId]);

  const rounds = recorded ?? loaded;
  return rounds && rounds.length > 0 ? <RoundList rounds={rounds} /> : null;
}
