import { useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CirclePause,
  Info,
  LoaderCircle,
  Minus,
  OctagonAlert,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { EmptyState, StageBadge } from "@/components/shared";
import type { StatusTone } from "@/components/shared";
import { FieldBlocks, FieldChips, splitFields } from "@/components/StageDetailFields";
import { Button } from "@/components/ui/button";
import type { RunRecord, RunStageRecord, StageStatus, TaskArtifactFile } from "@/lib/api";
import { CodeAndLinks, Markdown } from "@/lib/markdown";
import { verificationDrift, verificationDriftNote } from "@/lib/run-verification";
import { shortSha } from "@/lib/sha";
import { parseStageDetail, stageCommitSha } from "@/lib/stage-detail";
import type { ParsedStageDetail } from "@/lib/stage-detail";
import { cn, formatDuration, formatTime } from "@/lib/utils";
import {
  STAGE_LABELS,
  isLongSummary,
  orderStages,
  reportedDuration,
  stageRounds,
  stageStartedAt,
  statusTone,
} from "./helpers";
import { liveStep } from "./live-step";
import type { LiveStep } from "./live-step";
import { SelfReviewRounds } from "./SelfReviewRounds";

const STAGE_ICONS: Record<StageStatus, LucideIcon> = {
  succeeded: Check,
  failed: X,
  skipped: Minus,
  deferred: CirclePause,
  escalated: OctagonAlert,
  abandoned: CircleAlert,
};

const NODE_TONES: Record<StatusTone, string> = {
  success: "border-success-border bg-success-subtle text-success",
  warning: "border-warning-border bg-warning-subtle text-warning",
  danger: "border-danger-border bg-danger-subtle text-danger",
  info: "border-info-border bg-info-subtle text-info",
  attention: "border-attention-border bg-attention-subtle text-attention",
  neutral: "border-neutral-border bg-neutral-subtle text-neutral",
};

function hasParsedContent(parsed: ParsedStageDetail): boolean {
  return Boolean(
    parsed.markdown?.trim() ||
    (parsed.fields && parsed.fields.length > 0) ||
    parsed.fallback?.trim(),
  );
}

/** A stage opens by default when it ended badly and has something to show. */
function defaultOpen(stage: RunStageRecord, expandable: boolean): boolean {
  return expandable && stage.status !== "succeeded" && stage.status !== "skipped";
}

function isExpandable(stage: RunStageRecord): boolean {
  if (isLongSummary(stage.summary)) {
    return true;
  }
  return stage.detail ? hasParsedContent(parseStageDetail(stage.stage, stage.detail)) : false;
}

/**
 * Body of an expanded stage: scalar facts, prose (the stage summary when it is
 * the same text as the report), then rich blocks. Raw payload stays reachable
 * behind a quiet toggle.
 */
function StageBody({
  stage,
  runId,
  artifacts,
}: {
  stage: RunStageRecord;
  runId: number;
  artifacts: TaskArtifactFile[];
}) {
  const [rawOpen, setRawOpen] = useState(false);
  const parsed = stage.detail ? parseStageDetail(stage.stage, stage.detail) : {};
  const summary = stage.summary?.trim();

  if (parsed.fallback !== undefined && parsed.markdown === undefined && !parsed.fields) {
    return (
      <div className="space-y-3">
        {isLongSummary(summary) ? <SummaryText text={summary!} /> : null}
        <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted p-3 font-mono text-xs">
          {parsed.fallback}
        </pre>
      </div>
    );
  }

  const markdown = parsed.markdown?.trim() ? parsed.markdown : undefined;
  const summaryIsReport = markdown !== undefined && markdown.trim() === summary;
  const { compact, blocks } = splitFields(parsed.fields ?? []);

  return (
    <div className="space-y-4">
      <FieldChips fields={compact} />
      {isLongSummary(summary) && !summaryIsReport ? <SummaryText text={summary!} /> : null}
      {markdown ? <Markdown>{markdown}</Markdown> : null}
      <FieldBlocks fields={blocks} />
      {stage.stage === "auto_review" ? (
        <SelfReviewRounds stage={stage} runId={runId} artifacts={artifacts} />
      ) : null}
      {parsed.raw ? (
        <div>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setRawOpen((v) => !v)}
            aria-expanded={rawOpen}
            className="-ml-2 text-subtle-foreground"
          >
            {rawOpen ? <ChevronDown /> : <ChevronRight />}
            Raw payload
          </Button>
          {rawOpen ? (
            <pre className="mt-1 max-h-96 overflow-auto rounded-md border border-border bg-muted p-3 font-mono text-xs">
              {parsed.raw}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SummaryText({ text }: { text: string }) {
  return (
    <p className="max-w-[72ch] whitespace-pre-wrap break-words text-[0.875rem] leading-[1.6] text-foreground/90">
      <CodeAndLinks>{text}</CodeAndLinks>
    </p>
  );
}

function StageRow({
  stage,
  round,
  run,
  artifacts,
  last,
  open,
  onToggle,
}: {
  stage: RunStageRecord;
  /** Set when the run has more than one stage of this kind. */
  round?: number;
  run: RunRecord;
  artifacts: TaskArtifactFile[];
  last: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const tone = statusTone(stage.status);
  const duration = reportedDuration(stage);
  const Icon = STAGE_ICONS[stage.status];
  const commitSha = stageCommitSha(stage.stage, stage.detail);
  const expandable = isExpandable(stage);
  const long = isLongSummary(stage.summary);
  // The outcome stage repeats the run's outcome reason, which the header owns.
  const redundant = stage.stage === "outcome" && stage.summary === run.outcomeReason;
  const showHeadline = Boolean(stage.summary) && !redundant && (!open || !long);

  const heading = (
    <>
      <span className="font-medium text-foreground">
        {STAGE_LABELS[stage.stage]}
        {round !== undefined ? (
          <span className="font-normal text-muted-foreground"> · round {round}</span>
        ) : null}
      </span>
      {stage.status !== "succeeded" ? <StageBadge status={stage.status} /> : null}
      {commitSha ? (
        <code
          title={commitSha}
          className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] font-normal text-muted-foreground"
        >
          {shortSha(commitSha)}
        </code>
      ) : null}
      <span className="tabular ml-auto flex items-center gap-2 text-xs text-muted-foreground">
        {duration !== undefined ? <span>{formatDuration(duration)}</span> : null}
        <span className="text-subtle-foreground">{formatTime(stageStartedAt(stage))}</span>
        {expandable ? (
          open ? (
            <ChevronDown className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5" aria-hidden="true" />
          )
        ) : null}
      </span>
    </>
  );

  return (
    <li className="rd-stage" data-last={last || undefined}>
      <span className={cn("rd-node", NODE_TONES[tone])} aria-hidden="true">
        <Icon className="size-3" strokeWidth={2.5} />
      </span>
      <div className="min-w-0">
        {expandable ? (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            className="rd-stage-head -mx-2 w-[calc(100%+1rem)] rounded-md px-2 hover:bg-hover"
          >
            {heading}
          </button>
        ) : (
          <div className="rd-stage-head">{heading}</div>
        )}
        {showHeadline ? (
          <p
            className={cn(
              "mt-0.5 max-w-[72ch] text-[0.8125rem] leading-[1.5] text-muted-foreground",
              !open && "line-clamp-2",
            )}
          >
            <CodeAndLinks>{stage.summary ?? ""}</CodeAndLinks>
          </p>
        ) : null}
        {expandable && open ? (
          <div className="mt-3 border-l border-border pl-4 max-sm:-ml-9 max-sm:border-l-0 max-sm:pl-0">
            <StageBody stage={stage} runId={run.id} artifacts={artifacts} />
          </div>
        ) : null}
      </div>
    </li>
  );
}

/** The step an in-progress run is on now: no check mark, a clock while it runs. */
function LiveStepRow({ step }: { step: LiveStep }) {
  return (
    <li className="rd-stage" data-last data-live-step={step.active ? "active" : "idle"}>
      <span
        className={cn("rd-node", NODE_TONES[step.active ? "info" : "neutral"])}
        aria-hidden="true"
      >
        {step.active ? (
          <LoaderCircle className="size-3 motion-safe:animate-spin" strokeWidth={2.5} />
        ) : (
          <span className="size-1.5 rounded-full bg-current" />
        )}
      </span>
      <div className="min-w-0">
        <div className="rd-stage-head">
          <span className="font-medium text-foreground">{step.label}</span>
          {step.active ? <span className="text-xs text-muted-foreground">In progress</span> : null}
          {step.elapsed ? (
            <span className="tabular ml-auto text-xs text-muted-foreground">{step.elapsed}</span>
          ) : null}
        </div>
      </div>
    </li>
  );
}

/**
 * A succeeded outcome stage with no summary or detail only repeats the run's
 * status badge; hide it unless it is the only stage.
 */
function isEmptyOutcome(stage: RunStageRecord): boolean {
  return (
    stage.stage === "outcome" &&
    stage.status === "succeeded" &&
    !stage.summary?.trim() &&
    !stage.detail?.trim()
  );
}

/** Stages worth a timeline row, in the order their work began. */
export function visibleStages(stages: RunStageRecord[]): RunStageRecord[] {
  const visible = stages.filter((stage) => !isEmptyOutcome(stage));
  return orderStages(visible.length > 0 ? visible : stages);
}

/** Vertical stage timeline: one line per stage, full detail on demand. */
export function Timeline({
  run,
  stages: allStages,
  artifacts = [],
  compact = false,
}: {
  run: RunRecord;
  stages: RunStageRecord[];
  /** The run's artifacts; older self-review records rebuild their rounds from them. */
  artifacts?: TaskArtifactFile[];
  /** Quieter heading and spacing for pages where the timeline is secondary. */
  compact?: boolean;
}) {
  const stages = visibleStages(allStages);
  // Re-read on every render; the page's live polling re-renders it.
  const live = liveStep(run, stages);
  const rounds = stageRounds(stages);
  const tight = compact && stages.length <= 1;
  const drift = verificationDrift(stages);
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});
  const expandableIds = stages.filter(isExpandable).map((stage) => stage.id);

  function isOpen(stage: RunStageRecord): boolean {
    return overrides[stage.id] ?? defaultOpen(stage, isExpandable(stage));
  }
  const anyOpen = stages.some((stage) => isExpandable(stage) && isOpen(stage));

  function setAll(open: boolean): void {
    setOverrides(Object.fromEntries(expandableIds.map((id) => [id, open])));
  }

  return (
    <section aria-labelledby="rd-timeline-heading">
      <div className={cn("flex items-center gap-3", tight ? "mb-1.5" : "mb-3")}>
        <h3 id="rd-timeline-heading" className="section-title">
          Timeline
        </h3>
        {expandableIds.length > 0 ? (
          <Button variant="ghost" size="xs" className="ml-auto" onClick={() => setAll(!anyOpen)}>
            {anyOpen ? "Collapse all" : "Expand all"}
          </Button>
        ) : null}
      </div>
      {stages.length === 0 && !live ? (
        <EmptyState title="No stages recorded" body="This run has no stage records yet." />
      ) : (
        <>
          {drift ? (
            <p
              role="note"
              className="mb-3 flex max-w-[72ch] items-start gap-2 rounded-md border border-info-border bg-info-subtle px-3 py-2 text-[0.8125rem] leading-[1.5] text-foreground"
            >
              <Info className="mt-0.5 size-4 shrink-0 text-info" aria-hidden="true" />
              <span>{verificationDriftNote(drift)}</span>
            </p>
          ) : null}
          <ol className="rd-timeline">
            {stages.map((stage, index) => (
              <StageRow
                key={stage.id}
                stage={stage}
                round={rounds.get(stage.id)}
                run={run}
                artifacts={artifacts}
                last={!live && index === stages.length - 1}
                open={isOpen(stage)}
                onToggle={() => setOverrides((prev) => ({ ...prev, [stage.id]: !isOpen(stage) }))}
              />
            ))}
            {live ? <LiveStepRow step={live} /> : null}
          </ol>
        </>
      )}
    </section>
  );
}
