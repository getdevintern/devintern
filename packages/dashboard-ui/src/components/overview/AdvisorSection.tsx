/**
 * "Advisor" on the Overview: recurring problems found in the workspace's
 * recorded history. Open findings are listed; dismissed and resolved ones are
 * behind the filter, and ones marked as fixed are listed with the dismissed
 * ones. Dismiss, Mark as fixed, Reopen and Discuss need `act`; callers below
 * it see the findings without buttons. Pausing the automation of a finding
 * needs `admin`. Opportunities and the results of added automations follow
 * under their own headings (see `Opportunities.tsx`, `AutomationResults.tsx`).
 */

import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { CircleCheck, Hourglass, MessageSquare, RefreshCcw } from "lucide-react";

import { AddPackDialog } from "@/components/AddPackDialog";
import type { PackTarget } from "@/components/AddPackDialog";
import { EnableFeatureDialog } from "@/components/EnableFeatureDialog";
import { AutomationResults } from "@/components/overview/AutomationResults";
import { ADVISOR_SECTION_ID, consumeAdvisorFocus } from "@/components/overview/focus";
import { Opportunities } from "@/components/overview/Opportunities";
import { PANEL } from "@/components/overview/OverviewPanel";
import { PauseAutomationDialog, pausedNotice } from "@/components/overview/PauseAutomationDialog";
import { EmptyState, FilterGroup, StatusPill } from "@/components/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccessGate, usePageChatAllowed } from "@/lib/access";
import { findingQuote, findingSubject } from "@/lib/advisor-discuss";
import { usePoll } from "@/lib/api";
import {
  ADVISOR_CHANGED_EVENT,
  ADVISOR_POLL_MS,
  ADVISOR_URL,
  addPackAction,
  MAX_DISMISS_REASON_CHARS,
  setFindingStatus,
} from "@/lib/api-advisor";
import type {
  AdvisorAction,
  AdvisorEvidence,
  AdvisorFinding,
  AdvisorOpportunity,
  AdvisorResponse,
  AdvisorSkippedCheck,
  AdvisorStatus,
  AutomationResult,
} from "@/lib/api-advisor";
import { openAssistant } from "@/lib/assistant-bus";
import { isDemoMode } from "@/lib/demo";
import { DOCS_ORIGIN } from "@/lib/feedback-links";
import { pausableAutomation } from "@/lib/pause-automation";
import { automationHash, runHash } from "@/lib/routes";
import { cn, formatAge, formatAgo, formatTime } from "@/lib/utils";

/** Findings marked as fixed are listed under "Dismissed". */
type AdvisorFilter = Exclude<AdvisorStatus, "fixed">;
const FILTERS: readonly AdvisorFilter[] = ["open", "dismissed", "resolved"];
const FILTER_LABELS: Record<AdvisorFilter, string> = {
  open: "Open",
  dismissed: "Dismissed",
  resolved: "Resolved",
};

/** What each check looks for; an unknown (newer) check shows its id. */
const CHECK_LABELS: Record<string, string> = {
  "schedule-missed": "Missed schedules",
  "automation-failing": "Failing automations",
  "recurring-failure": "Repeated failures",
  "ci-fix-no-change": "CI repairs without changes",
  "verify-loops": "Repeated verify rounds",
  "automation-no-result": "Automations without results",
  "review-hold": "Auto-merge holds",
};

const checkLabel = (check: string) => CHECK_LABELS[check] ?? check;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function EvidenceLink({ evidence }: { evidence: AdvisorEvidence }) {
  if ("runId" in evidence) {
    return (
      <a className="ref-link tabular" href={runHash(evidence.runId)}>
        Run #{evidence.runId}
      </a>
    );
  }
  return (
    <a className="ref-link" href={automationHash(evidence.automationId)}>
      {evidence.automationId.replace(/^estimation:/, "")}
    </a>
  );
}

/**
 * "Open for 6d", "New" while the worker has not stored the opening, or when a
 * finding that is no longer open was first seen.
 */
function FindingAge({ finding, now }: { finding: AdvisorFinding; now: number }) {
  const { firstSeenAt, openedAt, status } = finding;
  const firstSeen = `First seen ${formatTime(firstSeenAt)}`;
  if (status !== "open") {
    return (
      <time dateTime={new Date(firstSeenAt).toISOString()} title={firstSeen} className="tabular">
        First seen {formatAgo(firstSeenAt, now)}
      </time>
    );
  }
  if (openedAt === undefined) return <span>New</span>;
  return (
    <time
      dateTime={new Date(openedAt).toISOString()}
      title={`Open since ${formatTime(openedAt)}. ${firstSeen}`}
      className="tabular"
    >
      {now - openedAt < 60_000 ? "Just found" : `Open for ${formatAge(openedAt, now)}`}
    </time>
  );
}

/** "Marked as fixed 2d ago · 3 later runs so far", while they are too few to tell. */
function FixedNote({ finding, now }: { finding: AdvisorFinding; now: number }) {
  const { status, fixedAt, laterRuns = 0 } = finding;
  if (status !== "fixed" || fixedAt === undefined) return null;
  return (
    <p className="text-xs text-muted-foreground">
      Marked as fixed{" "}
      <time dateTime={new Date(fixedAt).toISOString()} className="tabular">
        {formatTime(fixedAt)}
      </time>{" "}
      ({formatAgo(fixedAt, now)}) · {plural(laterRuns, "later run")} so far
    </p>
  );
}

/** What a person can do about a finding, most common first. */
function actionsFor({ status, fixedAt }: AdvisorFinding): readonly AdvisorAction[] {
  if (status === "open") return ["dismiss", "fixed"];
  if (status === "dismissed") return ["reopen", "fixed"];
  // A resolved finding has something to take back only when it was marked as fixed.
  return status === "fixed" || fixedAt !== undefined ? ["reopen"] : [];
}

const ACTION_LABELS: Record<AdvisorAction, string> = {
  dismiss: "Dismiss",
  fixed: "Mark as fixed",
  reopen: "Reopen",
};

function FindingRow({
  finding,
  now,
  busy,
  canChange,
  canDiscuss,
  onAction,
  onPause,
}: {
  finding: AdvisorFinding;
  now: number;
  busy: boolean;
  canChange: boolean;
  canDiscuss: boolean;
  onAction: (action: AdvisorAction) => void;
  /** Absent when the finding is about nothing this caller can pause. */
  onPause?: () => void;
}) {
  const subject = findingSubject(finding);
  const discussable = canDiscuss && subject !== null;
  const actions = canChange ? actionsFor(finding) : [];
  return (
    <li className="grid min-w-0 gap-1.5 px-4 py-3" data-finding-key={finding.key}>
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 text-[0.8125rem] font-medium [overflow-wrap:anywhere]">
          {finding.title}
        </h3>
        <StatusPill tone={finding.severity === "warning" ? "warning" : "info"} className="shrink-0">
          {finding.severity === "warning" ? "Warning" : "Info"}
        </StatusPill>
      </div>
      <p className="max-w-[72ch] text-xs [overflow-wrap:anywhere] text-muted-foreground">
        {finding.detail}
      </p>
      {finding.dismissedReason ? (
        <p className="max-w-[72ch] text-xs [overflow-wrap:anywhere] text-muted-foreground">
          Dismissed: {finding.dismissedReason}
        </p>
      ) : null}
      <FixedNote finding={finding} now={now} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs [overflow-wrap:anywhere] text-subtle-foreground">
        <FindingAge finding={finding} now={now} />
        {finding.evidence.map((evidence) => (
          <EvidenceLink
            key={"runId" in evidence ? evidence.runId : evidence.automationId}
            evidence={evidence}
          />
        ))}
        {finding.docsPath ? (
          <a
            className="ref-link"
            href={`${DOCS_ORIGIN}${finding.docsPath}`}
            target="_blank"
            rel="noreferrer"
            aria-label={`Guide: ${finding.title}`}
          >
            Guide
          </a>
        ) : null}
      </div>
      {discussable || onPause || actions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {discussable ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={`Discuss: ${finding.title}`}
              onClick={() =>
                openAssistant({ kind: "ask", context: subject, draft: findingQuote(finding) })
              }
            >
              <MessageSquare aria-hidden="true" />
              Discuss
            </Button>
          ) : null}
          {onPause ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              aria-label={`Pause: ${finding.title}`}
              onClick={onPause}
            >
              Pause
            </Button>
          ) : null}
          {actions.map((action) => (
            <Button
              key={action}
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              aria-label={`${ACTION_LABELS[action]}: ${finding.title}`}
              onClick={() => onAction(action)}
            >
              {ACTION_LABELS[action]}
            </Button>
          ))}
        </div>
      ) : null}
    </li>
  );
}

type AdvisorItem = AdvisorFinding | AdvisorOpportunity | AutomationResult;

function nounOf(item: AdvisorItem | null): "finding" | "suggestion" | "result" {
  if (!item || "check" in item) return "finding";
  return "automationId" in item ? "result" : "suggestion";
}

/** What a dismissal means, after the item's title. */
const DISMISSAL = {
  finding: "is hidden until it gets much worse, or goes away and comes back.",
  suggestion: "is not suggested again.",
  result: "is not shown again.",
};

/** Ask for the optional reason, then dismiss. */
function DismissDialog({
  item,
  onClose,
  onDismissed,
}: {
  item: AdvisorItem | null;
  onClose: () => void;
  onDismissed: (item: AdvisorItem) => void;
}) {
  const noun = nounOf(item);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The controlled dialog has no trigger, so it returns focus by itself.
  const opener = useRef<HTMLElement | null>(null);
  const close = () => {
    setReason("");
    setError(null);
    onClose();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!item || busy) return;
    setBusy(true);
    setError(null);
    const result = await setFindingStatus(item.key, "dismiss", reason);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    opener.current = null;
    close();
    onDismissed(item);
  };
  return (
    <Dialog open={item !== null} onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent
        data-slot="dismiss-finding-dialog"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement as HTMLElement | null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // The row is gone after a dismissal: stay in the section instead.
          (opener.current ?? document.getElementById(ADVISOR_SECTION_ID))?.focus();
        }}
      >
        <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>Dismiss this {noun}?</DialogTitle>
            <DialogDescription>
              “{item?.title}” {DISMISSAL[noun]} You can reopen it under “Dismissed”.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="dismiss-finding-reason">Reason (optional)</Label>
            <Input
              id="dismiss-finding-reason"
              value={reason}
              maxLength={MAX_DISMISS_REASON_CHARS}
              autoComplete="off"
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
          {error ? (
            <p role="alert" className="text-xs text-danger">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" size="sm" aria-busy={busy || undefined}>
              Dismiss {noun}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SkippedList({ skipped }: { skipped: readonly AdvisorSkippedCheck[] }) {
  return (
    <ul className="grid gap-1 text-xs [overflow-wrap:anywhere] text-muted-foreground">
      {skipped.map(({ check, key, reason }) => (
        <li key={key ?? check}>
          <span className="text-foreground">{checkLabel(check)}</span>
          {key ? ` (${key.slice(check.length + 1)})` : ""}: {reason}
        </li>
      ))}
    </ul>
  );
}

/** What was left out of the last evaluation, collapsed: it is no problem by itself. */
function SkippedChecks({ skipped }: { skipped: readonly AdvisorSkippedCheck[] }) {
  if (skipped.length === 0) return null;
  const checks = skipped.filter((item) => item.key === undefined);
  const subjects = new Set(
    skipped.flatMap(({ check, key }) => (key ? [key.slice(check.length + 1)] : [])),
  );
  const parts = [
    ...(checks.length > 0 ? [plural(checks.length, "check")] : []),
    ...(subjects.size > 0 ? [plural(subjects.size, "scheduled job")] : []),
  ];
  return (
    <details className="text-xs" data-slot="advisor-skipped">
      <summary className="cursor-pointer text-subtle-foreground">
        Skipped for now: {parts.join(", ")}
      </summary>
      <div className="mt-2">
        <SkippedList skipped={[...checks, ...skipped.filter((item) => item.key !== undefined)]} />
      </div>
    </details>
  );
}

function StateNote({
  state,
  icon,
  title,
  children,
}: {
  state: "clear" | "not-enough-data" | "not-evaluated";
  icon: ReactNode;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className={cn(PANEL, "flex items-start gap-2.5 px-4 py-3")} data-advisor-state={state}>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <div className="grid min-w-0 gap-1.5">
        <p className="text-[0.8125rem] font-medium">{title}</p>
        {children}
      </div>
    </div>
  );
}

const WAITING_ICON = <Hourglass className="size-4 text-subtle-foreground" aria-hidden="true" />;

/** Why nothing is open: not evaluated, too little data, or really nothing found. */
function NothingOpen({ report }: { report: AdvisorResponse }) {
  if (report.notEvaluated) {
    return (
      <StateNote state="not-evaluated" icon={WAITING_ICON} title="Not evaluated yet">
        <p className="text-xs text-muted-foreground">
          The advisor reads the worker&rsquo;s run history, and there is none yet. It checks once
          the worker has started.
        </p>
      </StateNote>
    );
  }
  const skippedChecks = report.skipped.filter((item) => item.key === undefined);
  if (report.checkCount !== undefined && skippedChecks.length >= report.checkCount) {
    return (
      <StateNote state="not-enough-data" icon={WAITING_ICON} title="Not enough data yet">
        <SkippedList skipped={skippedChecks} />
      </StateNote>
    );
  }
  return (
    <StateNote
      state="clear"
      icon={<CircleCheck className="size-4 text-success" aria-hidden="true" />}
      title={`No open problems in the last ${report.windowDays} days`}
    >
      <SkippedChecks skipped={report.skipped} />
    </StateNote>
  );
}

/** What marking as fixed or reopening did; `status` is what the finding became. */
function changeNotice(
  { title }: AdvisorItem,
  action: AdvisorAction,
  status: AdvisorStatus | undefined,
): string {
  if (action === "fixed") {
    return `Marked “${title}” as fixed. Until enough later runs show whether it is, it is listed under “Dismissed”.`;
  }
  return status === "resolved"
    ? `“${title}” is no longer reported, so it is now resolved.`
    : `Reopened “${title}”.`;
}

const filterOf = ({ status }: AdvisorItem): AdvisorFilter =>
  status === "fixed" ? "dismissed" : status;

/** The section for one evaluation; separated from polling for tests. */
export function AdvisorSection({ report, now }: { report: AdvisorResponse; now: number }) {
  const [filter, setFilter] = useState<AdvisorFilter>("open");
  const [dismissing, setDismissing] = useState<AdvisorItem | null>(null);
  const [adding, setAdding] = useState<PackTarget | null>(null);
  const [enabling, setEnabling] = useState<string | null>(null);
  const [pausing, setPausing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const act = useAccessGate("act");
  const canPause = useAccessGate("admin").allowed && !isDemoMode();
  const canDiscuss = usePageChatAllowed() && act.allowed;
  useEffect(() => consumeAdvisorFocus(), []);

  const { findings, opportunities = [], moreOpportunities = 0, results = [] } = report;
  const count = (status: AdvisorFilter) =>
    [...findings, ...opportunities, ...results].filter((item) => filterOf(item) === status).length;
  const shown = findings.filter((finding) => filterOf(finding) === filter);
  const shownOpportunities = opportunities.filter(({ status }) => status === filter);
  const shownResults = results.filter(({ status }) => status === filter);
  // Without anything behind it, the filter would only be noise.
  const filterable = filter !== "open" || count("dismissed") + count("resolved") > 0;

  const change = async (item: AdvisorItem, action: AdvisorAction) => {
    setError(null);
    setNotice(null);
    if (action === "dismiss") {
      setDismissing(item);
      return;
    }
    setBusy(true);
    const result = await setFindingStatus(item.key, action);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setNotice(changeNotice(item, action, result.status));
    document.getElementById(ADVISOR_SECTION_ID)?.focus();
  };

  return (
    <AdvisorFrame
      filter={
        filterable ? (
          <FilterGroup
            label="Advisor findings"
            options={FILTERS}
            value={filter}
            onChange={(next) => {
              setFilter(next);
              setError(null);
              setNotice(null);
            }}
            formatLabel={(status) => `${FILTER_LABELS[status]} (${count(status)})`}
          />
        ) : null
      }
    >
      {shown.length > 0 ? (
        <>
          <ul className={cn(PANEL, "divide-y divide-border")}>
            {shown.map((finding) => {
              const pausable = canPause ? pausableAutomation(finding) : null;
              return (
                <FindingRow
                  key={finding.key}
                  finding={finding}
                  now={now}
                  busy={busy}
                  canChange={act.allowed && !isDemoMode()}
                  canDiscuss={canDiscuss}
                  onAction={(action) => void change(finding, action)}
                  onPause={
                    pausable === null
                      ? undefined
                      : () => {
                          setError(null);
                          setNotice(null);
                          setPausing(pausable);
                        }
                  }
                />
              );
            })}
          </ul>
          {filter === "open" ? <SkippedChecks skipped={report.skipped} /> : null}
        </>
      ) : filter === "open" ? (
        <NothingOpen report={report} />
      ) : shownOpportunities.length + shownResults.length > 0 ? null : (
        <p className={cn(PANEL, "px-4 py-3 text-xs text-muted-foreground")}>
          No {filter} findings.
        </p>
      )}
      <Opportunities
        opportunities={shownOpportunities}
        status={filter}
        more={moreOpportunities}
        now={now}
        busy={busy}
        onAdd={(opportunity) => setAdding(addPackAction(opportunity))}
        onEnable={(opportunity) => setEnabling(opportunity.key)}
        onDismiss={(opportunity) => void change(opportunity, "dismiss")}
        onReopen={(opportunity) => void change(opportunity, "reopen")}
      />
      <AutomationResults
        results={shownResults}
        busy={busy}
        onDismiss={(result) => void change(result, "dismiss")}
        onReopen={(result) => void change(result, "reopen")}
      />
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
      <p role="status" className="text-xs text-muted-foreground empty:hidden">
        {notice}
      </p>
      <DismissDialog
        item={dismissing}
        onClose={() => setDismissing(null)}
        onDismissed={({ title }) => setNotice(`Dismissed “${title}”.`)}
      />
      <PauseAutomationDialog
        automationId={pausing}
        onClose={() => setPausing(null)}
        onPaused={(paused) => setNotice(pausedNotice(paused))}
      />
      <AddPackDialog
        target={adding}
        returnFocusId={ADVISOR_SECTION_ID}
        onClose={() => setAdding(null)}
      />
      <EnableFeatureDialog
        opportunityKey={enabling}
        returnFocusId={ADVISOR_SECTION_ID}
        onClose={() => setEnabling(null)}
      />
    </AdvisorFrame>
  );
}

function AdvisorFrame({ filter, children }: { filter?: ReactNode; children: ReactNode }) {
  return (
    <section
      id={ADVISOR_SECTION_ID}
      tabIndex={-1}
      aria-labelledby="ov-advisor-title"
      className="ov-focus-target grid min-w-0 gap-2.5 rounded-lg"
    >
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 id="ov-advisor-title" className="section-title">
          Advisor
        </h2>
        {filter}
      </header>
      {children}
    </section>
  );
}

/** The section fed by its own poll, so a failing read never blocks the Overview. */
export function AdvisorPanel({ now }: { now: number }) {
  const { data, error, refresh } = usePoll<AdvisorResponse>(ADVISOR_URL, ADVISOR_POLL_MS, {
    refreshOn: ADVISOR_CHANGED_EVENT,
  });
  if (data) return <AdvisorSection report={data} now={now} />;
  return (
    <AdvisorFrame>
      {error ? (
        <EmptyState
          title="Could not load the advisor's findings"
          body={error}
          action={
            <Button type="button" variant="outline" size="sm" onClick={refresh}>
              <RefreshCcw aria-hidden="true" /> Try again
            </Button>
          }
        />
      ) : (
        <div className="skeleton h-16 w-full" role="status" aria-label="Loading the advisor" />
      )}
    </AdvisorFrame>
  );
}
