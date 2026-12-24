import { useAccessGate } from "@/lib/access";
import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CirclePause,
  CircleX,
  Copy,
  ExternalLink,
  Info,
  OctagonAlert,
  RefreshCcw,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { AgentUsageSection } from "@/components/AgentUsage";
import { AskButton, SubjectChats } from "@/components/assistant/AskAssistant";
import { openAssistant } from "@/lib/assistant-bus";
import { RunResult } from "@/components/RunResult";
import { EmptyState, StatusBadge, StatusPill } from "@/components/shared";
import type { StatusTone } from "@/components/shared";
import { TicketKey } from "@/components/TicketKey";
import { Button } from "@/components/ui/button";
import { triggerRunRetry, usePoll } from "@/lib/api";
import { runAskContext } from "@/lib/assistant-context";
import { fetchTaskDetails, resumeTask } from "@/lib/api-tasks";
import { isDemoMode } from "@/lib/demo";
import { CodeAndLinks, Markdown } from "@/lib/markdown";
import { automationHash } from "@/lib/routes";
import { dropHeadline, runReport } from "@/lib/run-report";
import type { RunReport } from "@/lib/run-report";
import type { RunDetailResponse, RunLineageParent, RunRecord } from "@/lib/api";
import { formatRunOrigin } from "@/lib/run-origin";
import {
  isUnsuccessfulRun,
  KNOWN_ISSUE_LABEL,
  outcomeReasonText,
  runCause,
  succeededOutcome,
} from "@/lib/run-outcome";
import { runPrHref, runWorkLink } from "@/lib/run-work";
import { cn, formatDuration, formatTime } from "@/lib/utils";
import { attemptInfo, runTitle, statusTone } from "./run-detail/helpers";
import { BlocksSection } from "./run-detail/Blocks";
import { FailureBanner } from "./run-detail/FailureBanner";
import { SourcedFrom, SpawnedWorkSection } from "./run-detail/Lineage";
import { newerAttemptFor, NewerAttemptLine, supersedesRetry } from "./run-detail/NewerAttempt";
import { SuggestionsSection } from "./run-detail/Suggestions";
import { Reference } from "./run-detail/Reference";
import { ReportProblem } from "./run-detail/ReportProblem";
import {
  newRetryResult,
  RetryAuditList,
  RetryConfirm,
  RetryFeedback,
} from "./run-detail/RetryParts";
import { Timeline } from "./run-detail/Timeline";
// oxlint-disable-next-line import/no-unassigned-import -- view styles
import "./run-detail.css";

const PANEL_TONES: Record<StatusTone, string> = {
  success: "border-transparent",
  warning: "border-warning-border bg-warning-subtle",
  danger: "border-danger-border bg-danger-subtle",
  info: "border-info-border bg-info-subtle",
  attention: "border-attention-border bg-attention-subtle",
  neutral: "border-border bg-card",
};

const ICON_TONES: Record<StatusTone, string> = {
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  info: "text-info",
  attention: "text-attention",
  neutral: "text-neutral",
};

const PANEL_ICONS: Record<StatusTone, LucideIcon> = {
  success: CircleCheck,
  warning: CirclePause,
  danger: CircleX,
  info: Info,
  attention: OctagonAlert,
  neutral: Info,
};

/** Whether the failure banner renders for this run (see `FailureBanner`). */
function bannerShows(run: RunRecord): boolean {
  return isUnsuccessfulRun(run) && Boolean(run.outcomeClass ?? run.workStatus);
}

/** Whether the Report card, not the outcome panel, carries this run's headline. */
function reportLeadsHeadline(run: RunRecord, report?: RunReport): boolean {
  return Boolean(report?.headline) && run.status === "succeeded" && !headlineReason(run);
}

/**
 * The outcome reason that the outcome panel states as its headline. A known
 * issue on a completed task is not the headline: the task's result is, and
 * the known issue gets its own secondary line.
 */
function headlineReason(run: RunRecord): string | undefined {
  return succeededOutcome(run)?.kind === "known_issue" ? undefined : outcomeReasonText(run);
}

/** The outcome panel's headline, or undefined when another element states it. */
function outcomeHeadline(run: RunRecord, report?: RunReport): string | undefined {
  // A succeeded report run leads its Report card with the headline instead.
  if (reportLeadsHeadline(run, report)) return undefined;
  // The failure banner already states a classified run's cause.
  const bannerCause = bannerShows(run) ? runCause(run) : undefined;
  if (run.outcomeReason !== undefined && run.outcomeReason === bannerCause) return undefined;
  const reason = headlineReason(run) ?? report?.headline;
  if (reason || run.status !== "succeeded") return reason;
  if (runPrHref(run) && run.prNumber !== undefined) return `Pull request #${run.prNumber} opened`;
  return succeededOutcome(run)?.kind === "known_issue" ? "Task complete" : "Completed";
}

/** The one place every run answers "what happened": outcome, why, and retry state. */
function OutcomePanel({
  data,
  retry,
  report,
}: {
  data: RunDetailResponse;
  retry: RetryState;
  report?: RunReport;
}) {
  const { confirming, setConfirming, posting, feedback, handleRetry } = retry;
  const run = data.run;
  const outcome = succeededOutcome(run);
  // A genuine partial is a success with work left undone: warn, don't celebrate.
  const tone = outcome?.kind === "partial" ? "warning" : statusTone(run.status);
  const Icon = outcome?.kind === "partial" ? OctagonAlert : PANEL_ICONS[tone];
  const headline = outcomeHeadline(run, report);
  const knownIssue = outcome?.kind === "known_issue" ? outcome.detail : undefined;
  // A working run shows its live step on the timeline; "not retriable" adds nothing.
  const settled = run.status !== "succeeded" && run.status !== "in_progress";
  const notRetriable = data.retry.eligible || !settled ? undefined : data.retry.reason;
  const newer = newerAttemptFor(data);
  const quiet = tone === "success";
  if (!headline && !knownIssue && !notRetriable && !newer && !confirming && !feedback) {
    return null;
  }
  return (
    <div className={cn("space-y-2.5 rounded-lg border py-3", !quiet && "px-4", PANEL_TONES[tone])}>
      {headline ? (
        <p
          className={cn(
            "flex max-w-[72ch] items-start gap-2.5 leading-[1.5] text-foreground",
            quiet ? "text-[0.875rem]" : "text-[0.9375rem]",
          )}
        >
          <Icon className={cn("mt-[3px] size-4 shrink-0", ICON_TONES[tone])} aria-hidden="true" />
          <span>
            <CodeAndLinks>{headline}</CodeAndLinks>
          </span>
        </p>
      ) : null}
      {knownIssue ? (
        <p
          data-known-issue=""
          className="flex max-w-[72ch] items-start gap-2.5 text-[0.8125rem] leading-[1.5] text-muted-foreground"
        >
          <Info className="mt-0.5 size-4 shrink-0 opacity-60" aria-hidden="true" />
          <span>
            {KNOWN_ISSUE_LABEL}: <CodeAndLinks>{knownIssue}</CodeAndLinks>
          </span>
        </p>
      ) : null}
      {newer ? <NewerAttemptLine run={run} attempt={newer} /> : null}
      {notRetriable ? (
        <p className="flex max-w-[72ch] items-start gap-2.5 text-[0.8125rem] leading-[1.5] text-muted-foreground">
          <Info className="mt-0.5 size-4 shrink-0 opacity-60" aria-hidden="true" />
          <span>Not retriable: {notRetriable}</span>
        </p>
      ) : null}
      {confirming ? (
        <RetryConfirm
          taskKey={run.taskKey}
          kind={data.retry.kind}
          newerAttempt={newer}
          busy={posting}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void handleRetry()}
        />
      ) : null}
      {feedback ? (
        <RetryFeedback
          kind={feedback.kind}
          message={feedback.message}
          resultRun={newRetryResult(data.retry.audit, feedback.baselineAuditId)}
        />
      ) : null}
    </div>
  );
}

/** Collapsed report height; longer reports get a fade and a "Show full report" toggle. */
const RESULT_COLLAPSED_PX = 440;

/**
 * Collapsed height snapped to the end of the last whole block (paragraph, list,
 * table row or card) that fits, so the fade never slices through content.
 * Falls back to the plain limit when nothing sensible fits.
 */
function snapCollapsedHeight(el: HTMLElement): number {
  const root = el.firstElementChild;
  if (!root) return RESULT_COLLAPSED_PX;
  const top = el.getBoundingClientRect().top;
  const points: { bottom: number; heading: boolean }[] = [];
  for (const child of Array.from(root.children)) {
    const heading =
      /^H[1-6]$/.test(child.tagName) || (child.textContent ?? "").trim().endsWith(":");
    if (child.classList.contains("md-table-wrap")) {
      for (const row of Array.from(child.querySelectorAll("tbody > tr"))) {
        points.push({ bottom: row.getBoundingClientRect().bottom - top, heading: false });
      }
    } else {
      points.push({ bottom: child.getBoundingClientRect().bottom - top, heading });
    }
  }
  const fitting = points.filter((point) => point.bottom <= RESULT_COLLAPSED_PX);
  while (fitting.at(-1)?.heading) fitting.pop();
  const best = fitting.at(-1);
  return best && best.bottom >= RESULT_COLLAPSED_PX * 0.4
    ? Math.ceil(best.bottom) + 28
    : RESULT_COLLAPSED_PX;
}

/**
 * What a prompt automation delivered: its final report in a card, led by the
 * outcome headline, with the structured briefing behind a toggle. When
 * `leadsHeadline` is false the outcome panel owns the headline, so the body
 * drops its opening sentence instead.
 */
function ResultSection({
  report,
  leadsHeadline,
  showsHeadline,
}: {
  report: RunReport;
  leadsHeadline: boolean;
  showsHeadline: boolean;
}) {
  const [briefingOpen, setBriefingOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [collapsedPx, setCollapsedPx] = useState(RESULT_COLLAPSED_PX);
  const bodyRef = useRef<HTMLDivElement>(null);
  const body = showsHeadline ? dropHeadline(report.body) : report.body;

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      setOverflowing(el.scrollHeight > RESULT_COLLAPSED_PX + 80);
      // Measure only while unclamped (scrollHeight is the full height either way,
      // but child rects are only all laid out relative to the top when not clipped).
      setCollapsedPx(snapCollapsedHeight(el));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [body]);

  if (!body && !report.briefing && !leadsHeadline) return null;
  const clamped = overflowing && !expanded;
  const hasFooter = overflowing || Boolean(report.briefing);
  return (
    <section
      aria-labelledby="rd-result-heading"
      className="rounded-lg border border-border bg-card px-4 py-4 sm:px-5"
    >
      {leadsHeadline ? (
        <h3
          id="rd-result-heading"
          className="flex items-start gap-2.5 text-base leading-snug font-semibold tracking-tight"
        >
          <CircleCheck className="mt-[3px] size-4 shrink-0 text-success" aria-hidden="true" />
          <span>{report.headline}</span>
        </h3>
      ) : (
        <h3 id="rd-result-heading" className="section-title">
          Report
        </h3>
      )}
      {body ? (
        <div className="relative mt-3">
          <div
            ref={bodyRef}
            id="rd-result-body"
            className={cn(
              "min-w-0 overflow-hidden",
              "[overflow-wrap:anywhere] [&_pre]:[overflow-wrap:normal]",
              leadsHeadline && "sm:pl-[26px]",
            )}
            style={clamped ? { maxHeight: collapsedPx } : undefined}
          >
            <Markdown>{body}</Markdown>
          </div>
          {clamped ? <div className="rd-result-fade" aria-hidden="true" /> : null}
        </div>
      ) : null}
      {hasFooter ? (
        <div className="mt-3 flex items-center gap-1 border-t border-border pt-2.5">
          {overflowing ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setExpanded((open) => !open)}
              aria-expanded={expanded}
              aria-controls="rd-result-body"
              className="-ml-2 text-muted-foreground"
            >
              <ChevronDown className={expanded ? "rotate-180" : undefined} />
              {expanded ? "Show less" : "Show full report"}
            </Button>
          ) : null}
          {report.briefing ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setBriefingOpen((open) => !open)}
              aria-expanded={briefingOpen}
              aria-controls="rd-result-briefing"
              className={cn("text-muted-foreground", overflowing ? "ml-auto" : "-ml-2")}
            >
              {briefingOpen ? <ChevronDown /> : <ChevronRight />}
              Briefing
            </Button>
          ) : null}
        </div>
      ) : null}
      {report.briefing && briefingOpen ? (
        <div
          id="rd-result-briefing"
          className="mt-3 min-w-0 [overflow-wrap:anywhere] [&_pre]:[overflow-wrap:normal]"
        >
          <Markdown>{report.briefing}</Markdown>
        </div>
      ) : null}
    </section>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (insecure context): leave the value selectable.
    }
  }
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="max-sm:-my-2 max-sm:size-10"
      aria-label={copied ? `${label} copied` : label}
      title={label}
      onClick={() => void copy()}
    >
      {copied ? <Check className="text-success" /> : <Copy />}
    </Button>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 lg:flex lg:items-baseline lg:justify-between lg:gap-4">
      <dt className="text-xs text-subtle-foreground">{label}</dt>
      <dd className="mt-0.5 min-w-0 break-words text-[0.8125rem] lg:mt-0 lg:text-right">
        {children}
      </dd>
    </div>
  );
}

/** "Dashboard chat <id>" for a run started from a PR feedback card; the chat reopens in the drawer. */
function DashboardRequest({ run }: { run: RunRecord }) {
  const caller = run.dashboardActor?.replace(/^dashboard:/, "");
  return (
    <>
      {run.dashboardChatId ? (
        <button
          type="button"
          className="text-primary underline-offset-2 hover:underline"
          data-testid="run-dashboard-chat"
          onClick={() => openAssistant({ kind: "chat", chatId: run.dashboardChatId as string })}
        >
          dashboard chat {run.dashboardChatId.slice(0, 8)}
        </button>
      ) : (
        "the dashboard"
      )}
      {caller ? <span className="text-muted-foreground"> by {caller}</span> : null}
    </>
  );
}

function Facts({
  run,
  attempt,
  total,
  parent,
}: {
  run: RunRecord;
  attempt?: number;
  total?: number;
  parent?: RunLineageParent | null;
}) {
  const prHref = runPrHref(run);
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 lg:grid-cols-1 lg:gap-y-2.5">
      <Fact label="Origin">{formatRunOrigin(run.origin)}</Fact>
      {run.dashboardProposalId ? (
        <Fact label="Requested from">
          <DashboardRequest run={run} />
        </Fact>
      ) : null}
      {parent ? (
        <Fact label="Sourced from">
          <SourcedFrom parent={parent} />
        </Fact>
      ) : null}
      {run.tracker ? <Fact label="Tracker">{run.tracker}</Fact> : null}
      {run.harness ? <Fact label="Harness">{run.harness}</Fact> : null}
      {attempt !== undefined ? (
        <Fact label="Attempt">
          <span className="tabular">
            {attempt}
            {total ? <span className="text-muted-foreground"> of {total}</span> : null}
          </span>
        </Fact>
      ) : null}
      <Fact label="Started">
        <span className="tabular">{formatTime(run.startedAt)}</span>
      </Fact>
      <Fact label="Duration">
        <span className="tabular">
          {run.finishedAt ? formatDuration(run.finishedAt - run.startedAt) : "in progress"}
        </span>
      </Fact>
      {run.repo ? <Fact label="Repository">{run.repo}</Fact> : null}
      {prHref ? (
        <Fact label="Pull request">
          <RunResult run={{ prNumber: run.prNumber, prUrl: run.prUrl, repo: run.repo }} />
        </Fact>
      ) : null}
      {run.ticketKey ? (
        <Fact label="Ticket">
          <RunResult run={{ ticketKey: run.ticketKey, ticketUrl: run.ticketUrl }} />
        </Fact>
      ) : null}
      {run.branch ? (
        <div className="col-span-full min-w-0">
          <dt className="text-xs text-subtle-foreground">Branch</dt>
          <dd className="mt-0.5 flex items-start gap-1">
            <code className="min-w-0 break-all font-mono text-xs leading-5">{run.branch}</code>
            <CopyButton text={run.branch} label="Copy branch name" />
          </dd>
        </div>
      ) : null}
    </dl>
  );
}

/** Retry confirmation/POST state for a run, including terminal feedback. */
function useRetry(data: RunDetailResponse | null | undefined, refresh: () => void) {
  const [confirming, setConfirming] = useState(false);
  const [posting, setPosting] = useState(false);
  // `baselineAuditId` is the newest audit entry before a successful retry, so
  // the banner links only the run produced by this click's entry.
  const [feedback, setFeedback] = useState<{
    kind: "success" | "error";
    message: string;
    baselineAuditId?: number;
  } | null>(null);

  async function handleRetry() {
    if (!data) {
      return;
    }
    setPosting(true);
    try {
      const baselineAuditId = data.retry.audit[0]?.id ?? -1;
      const { ok, body } = await triggerRunRetry(data.run.id);
      if (ok) {
        const scheduled = body.status === "scheduled";
        const pidSuffix = body.pid !== undefined ? ` (pid ${body.pid})` : "";
        if (data.retry.kind === "automation") {
          const triggered = body.status === "triggered";
          setFeedback({
            baselineAuditId,
            kind: triggered ? "success" : "error",
            message: triggered
              ? `Automation re-run triggered. A fresh run will appear in the run list shortly.`
              : "Could not trigger the automation re-run.",
          });
        } else if (data.retry.kind === "injected") {
          setFeedback({
            baselineAuditId,
            kind: "success",
            message: `Re-queued. The worker will resume ${data.run.taskKey} on its next poll.`,
          });
        } else {
          setFeedback({
            baselineAuditId,
            kind: "success",
            message: scheduled
              ? `Retry scheduled. The worker will start a fresh run for ${data.run.taskKey} shortly.`
              : `Retry triggered${pidSuffix}. A fresh run for ${data.run.taskKey} will appear in the run list shortly.`,
          });
        }
        setConfirming(false);
        refresh();
      } else {
        setFeedback({ kind: "error", message: body.error ?? "Could not trigger the retry." });
      }
    } catch (cause: unknown) {
      setFeedback({
        kind: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setPosting(false);
    }
  }

  return { confirming, setConfirming, posting, feedback, setFeedback, handleRetry };
}

type RetryState = ReturnType<typeof useRetry>;

/** Re-queue a resumable ad-hoc task when the generic retry action is not offered. */
function ResumeTaskButton({
  taskKey,
  onResumed,
  setFeedback,
}: {
  taskKey: string;
  onResumed: () => void;
  setFeedback: (value: { kind: "success" | "error"; message: string } | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const resume = async () => {
    setBusy(true);
    const result = await resumeTask(taskKey);
    setBusy(false);
    if (result.ok) {
      setFeedback({ kind: "success", message: "Re-queued; the worker resumes this branch." });
      onResumed();
    } else {
      setFeedback({ kind: "error", message: result.error ?? "Could not resume the task." });
    }
  };
  return (
    <Button onClick={() => void resume()} disabled={busy}>
      <RefreshCcw />
      {busy ? "Re-queuing…" : "Resume task"}
    </Button>
  );
}

/** Answer-first header: identity, outcome and why, what to do next. */
export function RunHeader({
  data,
  retry,
  report,
  resumable,
  onResumed,
}: {
  data: RunDetailResponse;
  retry: RetryState;
  report?: RunReport;
  /** Settled ad-hoc task whose branch still has work to continue. */
  resumable?: { reason: string };
  onResumed?: () => void;
}) {
  const { confirming, setConfirming, setFeedback } = retry;
  const act = useAccessGate("act");
  const run = data.run;
  const work = runWorkLink(run);
  const rawTitle = runTitle(run);
  // Automation runs title their prompt with the automation id, which the
  // heading already shows; don't print it twice.
  const title =
    rawTitle && rawTitle.toLowerCase() !== work.label.toLowerCase() ? rawTitle : undefined;
  const automationLink =
    run.automationId && work.label === run.automationId && !work.href
      ? automationHash(run.automationId)
      : undefined;
  const prHref = runPrHref(run);
  const askContext = runAskContext(run);
  return (
    <header className="space-y-4">
      <FailureBanner run={run} canReport={!isDemoMode()} />
      <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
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
            {succeededOutcome(run)?.kind === "partial" ? (
              <StatusPill tone="warning">partly done</StatusPill>
            ) : (
              <StatusBadge status={run.status} />
            )}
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
        <div className="flex flex-wrap items-center gap-2 max-sm:[&_a]:min-h-10 max-sm:[&_button]:min-h-10">
          {data.retry.eligible && !confirming && !isDemoMode() ? (
            <Button
              variant={supersedesRetry(newerAttemptFor(data)) ? "outline" : "default"}
              disabled={!act.allowed}
              title={act.hint}
              onClick={() => {
                setFeedback(null);
                setConfirming(true);
              }}
            >
              <RefreshCcw />
              {data.retry.kind === "automation"
                ? "Re-run automation"
                : data.retry.kind === "injected"
                  ? "Re-queue task"
                  : "Retry this run"}
            </Button>
          ) : null}
          {resumable && !data.retry.eligible && run.taskKey ? (
            <ResumeTaskButton
              taskKey={run.taskKey}
              onResumed={onResumed ?? (() => {})}
              setFeedback={setFeedback}
            />
          ) : null}
          {prHref ? (
            <Button variant="outline" asChild>
              <a href={prHref} target="_blank" rel="noreferrer">
                Open PR
                <ExternalLink />
              </a>
            </Button>
          ) : null}
          {run.ticketUrl && run.ticketKey ? (
            <Button variant="outline" asChild>
              <a href={run.ticketUrl} target="_blank" rel="noreferrer">
                Open ticket
                <ExternalLink />
              </a>
            </Button>
          ) : null}
          <AskButton context={askContext} />
          {/* The banner carries a pre-filled report action for DevIntern problems. */}
          {isDemoMode() || (bannerShows(run) && run.outcomeClass === "internal") ? null : (
            <ReportProblem run={run} />
          )}
        </div>
      </div>

      <SubjectChats context={askContext} />
      <OutcomePanel data={data} retry={retry} report={report} />
    </header>
  );
}

/** Fetch a local ad-hoc task's resumable flag for this run (best-effort). */
function useTaskResumable(data: RunDetailResponse | null): { reason: string } | null {
  const [resumable, setResumable] = useState<{ reason: string } | null>(null);
  const key = data?.run.origin === "local" ? data.run.taskKey : undefined;
  const runId = data?.run.id;
  useEffect(() => {
    if (!key) {
      setResumable(null);
      return;
    }
    let active = true;
    void fetchTaskDetails(key).then((details) => {
      if (active) setResumable(details?.resumable ? { reason: details.resumableReason } : null);
    });
    return () => {
      active = false;
    };
  }, [key, runId]);
  return resumable;
}

/** One run: answer-first header, stage timeline, and reference tabs. */
export function RunDetailView({ runId }: { runId: number; onBack?: () => void }) {
  const { data, error, loading, refresh } = usePoll<RunDetailResponse>(`/api/runs/${runId}`);
  const retry = useRetry(data, refresh);
  const resumable = useTaskResumable(data);

  const run = data?.run;
  const logs = data?.harnessLogs ?? [];
  const { attempt, total } = run ? attemptInfo(run, logs) : {};
  const report = run && data ? runReport(run, data.stages) : undefined;

  return (
    <div className="space-y-6">
      {!data && loading ? (
        <div role="status" aria-label="Loading run details" className="space-y-3 py-2">
          <div className="skeleton h-7 w-64" />
          <div className="skeleton h-16 w-full" />
          <div className="skeleton h-40 w-full" />
        </div>
      ) : null}

      {error ? (
        data ? (
          <div
            role="status"
            className="rounded-md border border-danger-border bg-danger-subtle px-3 py-2 text-sm"
          >
            Could not refresh this run. Showing the last loaded details. {error}
          </div>
        ) : (
          <div className="space-y-3">
            <EmptyState title="Could not load run" body={error} />
            <Button variant="outline" size="sm" onClick={refresh}>
              <RefreshCcw /> Try again
            </Button>
          </div>
        )
      ) : null}

      {data && run ? (
        <>
          <RunHeader
            data={data}
            retry={retry}
            report={report}
            resumable={resumable ?? undefined}
            onResumed={refresh}
          />

          <div className="rd-grid" data-report={report ? "" : undefined}>
            <div className="rd-main-area min-w-0 space-y-6">
              {report ? (
                <ResultSection
                  report={report}
                  leadsHeadline={reportLeadsHeadline(run, report)}
                  showsHeadline={!headlineReason(run)}
                />
              ) : null}
              <SuggestionsSection run={run} suggestions={data.suggestions} onChanged={refresh} />
              <SpawnedWorkSection spawned={data.lineage?.spawned} />
              <Timeline
                run={run}
                stages={data.stages}
                artifacts={data.artifacts}
                compact={Boolean(report)}
              />
              <AgentUsageSection
                usage={data.agentUsage}
                empty="No finished agent calls recorded for this run."
                heading="h3"
              />
            </div>
            <aside aria-label="Run facts" className="rd-rail space-y-6">
              <Facts run={run} attempt={attempt} total={total} parent={data.lineage?.parent} />
              <BlocksSection blocks={data.blocks} />
              <RetryAuditList entries={data.retry.audit} />
            </aside>
            <div className="rd-reference-area min-w-0">
              <Reference run={run} logs={logs} artifacts={data.artifacts ?? []} />
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
