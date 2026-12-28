import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, CornerDownRight, SearchX } from "lucide-react";

import { OutcomeClassBadge } from "@/components/OutcomeClassBadge";
import { TrialBadge } from "@/components/TrialBadge";
import { RunSearchField } from "@/components/RunSearchField";
import { RunResult } from "@/components/RunResult";
import { EmptyState, FilterSelect, StatusBadge } from "@/components/shared";
import { TicketKey } from "@/components/TicketKey";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { usePoll } from "@/lib/api";
import type { RunOrigin, RunOutcomeClass, RunRecord, RunStatus, RunsResponse } from "@/lib/api";
import { groupRunAttempts } from "@/lib/run-groups";
import { formatRunOrigin } from "@/lib/run-origin";
import { hiddenSearchMatch } from "@/lib/run-search";
import { cleanTitle } from "@/lib/task-activity";
import { RUN_ORIGINS, RUN_STATUSES } from "@/lib/routes";
import type { RunsQuery } from "@/lib/routes";
import {
  OUTCOME_CLASSES,
  OUTCOME_CLASS_META,
  isUnsuccessfulRun,
  outcomeReasonText,
  runCause,
  succeededOutcome,
} from "@/lib/run-outcome";
import { runPrHref, runWorkLink } from "@/lib/run-work";
import { cn, formatDuration, formatPastTime } from "@/lib/utils";

const PAGE_SIZE = 25;

const STATUS_FILTERS: (RunStatus | "all")[] = ["all", ...RUN_STATUSES];
const ORIGIN_FILTERS: (RunOrigin | "all")[] = ["all", ...RUN_ORIGINS];
const CLASS_FILTERS: (RunOutcomeClass | "all")[] = ["all", ...OUTCOME_CLASSES];

function pageCount(total: number): number {
  return Math.max(1, Math.ceil(total / PAGE_SIZE));
}

/** Poll the page of runs `query` names, moving a page past the end back to the last one. */
function useRunsPage(query: RunsQuery, onQueryChange: (query: RunsQuery) => void) {
  const { status, origin, outcomeClass, search, page = 1 } = query;
  const url = useMemo(() => {
    const params = new URLSearchParams({
      limit: String(PAGE_SIZE),
      offset: String((page - 1) * PAGE_SIZE),
    });
    if (status) params.set("status", status);
    if (origin) params.set("origin", origin);
    if (outcomeClass) params.set("outcomeClass", outcomeClass);
    if (search) params.set("search", search);
    return `/api/runs?${params}`;
  }, [status, origin, outcomeClass, search, page]);

  const { data, dataUrl, error } = usePoll<RunsResponse>(url);

  // A bookmarked or restored URL can name a page past the end.
  // `data` still answers the previous URL until the new response arrives.
  const current = dataUrl === url;
  const lastPage = data && current ? pageCount(data.total) : undefined;
  const pastEnd = lastPage !== undefined && page > lastPage;
  useEffect(() => {
    if (pastEnd) onQueryChange({ ...query, page: lastPage });
  }, [pastEnd, lastPage, query, onQueryChange]);

  return { data, current, error };
}

/** Paginated, filterable list of worker runs; filters and page live in the route. */
export function RunsView({
  onOpenRun,
  query,
  onQueryChange,
}: {
  onOpenRun: (id: number) => void;
  query: RunsQuery;
  onQueryChange: (query: RunsQuery) => void;
}) {
  const status = query.status ?? "all";
  const origin = query.origin ?? "all";
  const outcomeClass = query.outcomeClass ?? "all";
  const page = (query.page ?? 1) - 1;
  const setPage = (next: number) => onQueryChange({ ...query, page: next + 1 });
  /** A filter change starts again from the first page. */
  const setFilter = (change: RunsQuery) => onQueryChange({ ...query, ...change, page: undefined });

  const { data, current, error } = useRunsPage(query, onQueryChange);
  // An empty answer to the previous query says nothing about this one.
  const loading = !data || (!current && data.runs.length === 0);

  return (
    <div className="space-y-4">
      <div className="toolbar runs-toolbar">
        <RunSearchField
          term={query.search ?? ""}
          onSearch={(term) => setFilter({ search: term || undefined })}
        />
        <FilterSelect
          label="Status"
          options={STATUS_FILTERS}
          value={status}
          onChange={(next) => setFilter({ status: next === "all" ? undefined : next })}
        />
        <FilterSelect
          label="Origin"
          options={ORIGIN_FILTERS}
          value={origin}
          formatLabel={(option) => (option === "all" ? "all" : formatRunOrigin(option))}
          onChange={(next) => setFilter({ origin: next === "all" ? undefined : next })}
        />
        <FilterSelect
          label="Class"
          options={CLASS_FILTERS}
          value={outcomeClass}
          formatLabel={(option) => (option === "all" ? "all" : OUTCOME_CLASS_META[option].label)}
          onChange={(next) => setFilter({ outcomeClass: next === "all" ? undefined : next })}
        />
        {data ? (
          <>
            <span className="toolbar-spacer runs-count" />
            <span className="subtle-text tabular runs-count">
              {data.total} {data.total === 1 ? "run" : "runs"}
            </span>
          </>
        ) : null}
      </div>

      {error ? <EmptyState title="Could not load runs" body={error} /> : null}

      {loading && !error ? <RunsSkeleton /> : null}

      {data && current && data.runs.length === 0 && page === 0 ? (
        <NoRuns query={query} onClear={() => onQueryChange({})} />
      ) : null}

      {data && data.runs.length > 0 ? (
        <RunsTable runs={data.runs} onOpenRun={onOpenRun} search={query.search} />
      ) : null}

      {data ? <RunsPager page={page} total={data.total} onPage={setPage} /> : null}
    </div>
  );
}

/** Range and previous/next buttons; nothing when everything fits on one page. */
function RunsPager({
  page,
  total,
  onPage,
}: {
  /** 0-based page. */
  page: number;
  total: number;
  onPage: (page: number) => void;
}) {
  if (total <= PAGE_SIZE) return null;
  return (
    <div className="runs-pager flex items-center justify-end gap-2 text-sm text-muted-foreground">
      <span className="tabular">
        {page * PAGE_SIZE + 1}–{Math.min(total, (page + 1) * PAGE_SIZE)} of {total}
      </span>
      <Button
        variant="outline"
        size="icon-sm"
        disabled={page === 0}
        onClick={() => onPage(page - 1)}
        aria-label="Previous page"
      >
        <ChevronLeft />
      </Button>
      <Button
        variant="outline"
        size="icon-sm"
        disabled={page + 1 >= pageCount(total)}
        onClick={() => onPage(page + 1)}
        aria-label="Next page"
      >
        <ChevronRight />
      </Button>
    </div>
  );
}

/** Empty list: nothing recorded yet, or nothing that matches the search and filters. */
function NoRuns({ query, onClear }: { query: RunsQuery; onClear: () => void }) {
  const { search } = query;
  const filtered = Boolean(query.status || query.origin || query.outcomeClass);
  if (!search && !filtered) {
    return (
      <EmptyState
        title="No runs yet"
        body="Runs appear here as the worker picks up tasks, PR mentions, and scheduled automations."
      />
    );
  }
  const body = search
    ? `Nothing matches “${search}”${filtered ? " with these filters" : ""}.`
    : "No run matches these filters.";
  const clearLabel = [
    "Clear",
    search && "search",
    search && filtered && "and",
    filtered && "filters",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <EmptyState
      title="No matching runs"
      body={body}
      icon={SearchX}
      action={
        <Button variant="outline" size="sm" onClick={onClear}>
          {clearLabel}
        </Button>
      }
    />
  );
}

function runAttempt(run: RunRecord): number | undefined {
  return run.attempt && run.attempt > 0 ? run.attempt : undefined;
}

function formatFullTime(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

/** Relative time for recent starts, clock time for yesterday, date beyond that. */
export const formatStarted = formatPastTime;

/**
 * The column is too narrow for "Yesterday 11:59 PM" or a date on one line, so
 * those break into two tight lines, no taller than the row's open button.
 */
const STARTED_CELL =
  "whitespace-normal text-balance px-4 text-right leading-3.5 tabular-nums text-muted-foreground";

const OUTCOME_TONE: Partial<Record<RunStatus, string>> = {
  failed: "text-danger",
  escalated: "text-attention",
};

/** "Partly done: …" for a succeeded run that left part of its goal undone. */
function partialText(run: RunRecord): string | undefined {
  return succeededOutcome(run)?.kind === "partial" ? outcomeReasonText(run) : undefined;
}

function hasResultLink(run: RunRecord): boolean {
  return Boolean(run.ticketKey) || run.prNumber !== undefined || Boolean(runPrHref(run));
}

/** Whether a run shows an outcome class badge with its cause underneath. */
function classifiedRun(run: RunRecord): run is RunRecord & { outcomeClass: RunOutcomeClass } {
  return run.outcomeClass !== undefined && isUnsuccessfulRun(run);
}

/**
 * A classified run: the class badge, then the cause as a secondary line
 * (`verify: remote branch … not found`), plus any PR link.
 */
function ClassifiedOutcome({
  run,
  wrap,
}: {
  run: RunRecord & { outcomeClass: RunOutcomeClass };
  wrap: boolean;
}) {
  const cause = runCause(run);
  return (
    <span className="flex min-w-0 flex-col items-start gap-1">
      <span className="flex min-w-0 items-center gap-2">
        <OutcomeClassBadge outcomeClass={run.outcomeClass} />
        {hasResultLink(run) ? (
          <span className="shrink-0">
            <RunResult run={run} />
          </span>
        ) : null}
      </span>
      {cause ? (
        <span
          className={cn(
            "max-w-full min-w-0 text-[0.8125rem] [overflow-wrap:anywhere]",
            wrap ? "line-clamp-2" : "truncate",
            OUTCOME_TONE[run.status] ?? "text-muted-foreground",
          )}
          title={cause}
        >
          {cause}
        </span>
      ) : null}
    </span>
  );
}

/** Outcome reason for non-successful runs, live step for running ones, plus any PR link. */
function RunOutcome({ run, wrap = false }: { run: RunRecord; wrap?: boolean }) {
  if (classifiedRun(run)) return <ClassifiedOutcome run={run} wrap={wrap} />;
  const reason =
    run.status === "in_progress"
      ? run.step
        ? `Step: ${run.step}`
        : undefined
      : run.status === "succeeded"
        ? partialText(run)
        : run.outcomeReason;
  const partial = run.status === "succeeded" && reason !== undefined;
  const link = hasResultLink(run);
  if (!reason && !link) return <span className="subtle-text">–</span>;
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      {reason ? (
        <span
          className={cn(
            "min-w-0 text-[0.8125rem] [overflow-wrap:anywhere]",
            wrap ? "line-clamp-2" : "truncate",
            partial ? "text-warning" : (OUTCOME_TONE[run.status] ?? "text-muted-foreground"),
          )}
          title={reason}
        >
          {reason}
        </span>
      ) : null}
      {link ? (
        <span className="shrink-0">
          <RunResult run={run} />
        </span>
      ) : null}
    </span>
  );
}

function runContext(run: RunRecord): string {
  const attempt = runAttempt(run);
  return [formatRunOrigin(run.origin), attempt ? `attempt ${attempt}` : undefined, run.repo]
    .filter(Boolean)
    .join(" · ");
}

/** Task title, plus the value a search matched when the row does not show it. */
function RunTitle({ run, search }: { run: RunRecord; search?: string }) {
  const title = cleanTitle(run.taskTitle);
  const match = hiddenSearchMatch(run, search);
  return (
    <>
      {title ? (
        <div
          className="line-clamp-2 whitespace-normal text-[0.8125rem] text-muted-foreground [overflow-wrap:anywhere]"
          title={title}
        >
          {title}
        </div>
      ) : null}
      {match ? (
        <div className="whitespace-normal text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {match}
        </div>
      ) : null}
    </>
  );
}

function RunsSkeleton() {
  return (
    <div
      className="overflow-hidden rounded-lg border border-border bg-card"
      aria-busy="true"
      aria-label="Loading runs"
    >
      {Array.from({ length: 8 }, (_, index) => (
        <div
          key={index}
          className="flex items-center gap-4 border-b border-border px-4 py-3 last:border-b-0"
        >
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="skeleton h-4 w-48 max-w-full" />
            <div className="skeleton h-3 w-32 max-w-full" />
          </div>
          <div className="skeleton h-6 w-20" />
          <div className="skeleton hidden h-4 w-40 md:block" />
        </div>
      ))}
    </div>
  );
}

function runDuration(run: RunRecord): string {
  return run.finishedAt ? formatDuration(run.finishedAt - run.startedAt) : "…";
}

/** "3 earlier" toggle that reveals the earlier attempts folded under a run. */
function AttemptsToggle({
  count,
  expanded,
  onToggle,
  label,
}: {
  count: number;
  expanded: boolean;
  onToggle: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={`${expanded ? "Hide" : "Show"} ${count} earlier ${count === 1 ? "attempt" : "attempts"} of ${label}`}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      className="runs-attempts-toggle inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-raised px-1.5 py-0.5 text-[0.6875rem] font-medium text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
    >
      <ChevronDown
        aria-hidden="true"
        className={cn("size-3 transition-transform duration-150", !expanded && "-rotate-90")}
      />
      <span className="tabular-nums">{count} earlier</span>
    </button>
  );
}

function attemptLabel(run: RunRecord): string {
  const attempt = runAttempt(run);
  return attempt ? `Attempt ${attempt}` : "Earlier attempt";
}

/**
 * The runs list. Desktop reads in scanning order — work (with origin, attempt
 * and repo underneath), status, outcome, when, how long. Narrow screens get a
 * stacked list instead of a truncated table. Repeated attempts at the same
 * work fold under their newest run; an "N earlier" toggle reveals them.
 */
export function RunsTable({
  runs,
  onOpenRun,
  now = Date.now(),
  search,
}: {
  runs: RunRecord[];
  onOpenRun: (id: number) => void;
  /** Term the runs were found by, to show a match the row would otherwise hide. */
  search?: string;
  now?: number;
}) {
  const groups = useMemo(() => groupRunAttempts(runs), [runs]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const openButton = (run: RunRecord, label: string) => (
    <Button
      variant="ghost"
      size="icon-sm"
      className="runs-open-btn"
      aria-label={`Open run ${label}`}
      onClick={(event) => {
        event.stopPropagation();
        onOpenRun(run.id);
      }}
    >
      <ChevronRight aria-hidden="true" />
    </Button>
  );

  return (
    <>
      <div className="hidden overflow-hidden rounded-lg border border-border bg-card md:block">
        <Table className="table-fixed text-sm">
          <colgroup>
            <col />
            <col className="w-28" />
            <col className="w-[24%]" />
            <col className="w-24" />
            <col className="w-36" />
            <col className="w-24" />
            <col className="w-10" />
          </colgroup>
          <TableHeader>
            <TableRow>
              <TableHead className="px-4">Work</TableHead>
              <TableHead className="px-2">Status</TableHead>
              <TableHead className="px-4">Outcome</TableHead>
              <TableHead className="px-4">Harness</TableHead>
              <TableHead className="px-4 text-right">Started</TableHead>
              <TableHead className="pl-4 pr-2 text-right">Duration</TableHead>
              <TableHead className="w-10 px-2">
                <span className="sr-only">Open run</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {groups.map((group) => {
              const run = group.latest;
              const work = runWorkLink(run);
              const isOpen = expanded.has(group.key);
              return (
                <Fragment key={group.key}>
                  <TableRow onClick={() => onOpenRun(run.id)} className="cursor-pointer">
                    <TableCell className="px-4 py-2.5">
                      <div className="flex items-start gap-2 font-medium" title={work.label}>
                        <span className="line-clamp-2 min-w-0 whitespace-normal [overflow-wrap:anywhere] [&_.ref-link]:inline! [&_.ref-link_svg]:ml-1 [&_.ref-link_svg]:inline [&_.ref-link_svg]:align-[-1px]">
                          <TicketKey label={work.label} href={work.href} />
                        </span>
                      </div>
                      <RunTitle run={run} search={search} />
                      <div className="mt-0.5 flex min-w-0 items-center gap-2">
                        <span
                          className="truncate text-xs text-subtle-foreground"
                          title={run.branch ?? runContext(run)}
                        >
                          {runContext(run)}
                        </span>
                        {group.earlier.length > 0 ? (
                          <AttemptsToggle
                            count={group.earlier.length}
                            expanded={isOpen}
                            label={work.label}
                            onToggle={() => toggle(group.key)}
                          />
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="px-2 py-2.5">
                      <div className="flex flex-col items-start gap-1">
                        <StatusBadge status={run.status} />
                        <TrialBadge run={run} />
                      </div>
                    </TableCell>
                    <TableCell className="px-4 py-2.5">
                      <RunOutcome run={run} />
                    </TableCell>
                    <TableCell className="px-4 py-2.5 text-[0.8125rem] text-subtle-foreground">
                      {run.harness ?? "–"}
                    </TableCell>
                    <TableCell
                      className={cn(STARTED_CELL, "py-2.5")}
                      title={formatFullTime(run.startedAt)}
                    >
                      {formatStarted(run.startedAt, now)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap py-2.5 pl-4 pr-2 text-right tabular-nums text-muted-foreground">
                      {runDuration(run)}
                    </TableCell>
                    <TableCell className="px-1 py-2.5">{openButton(run, work.label)}</TableCell>
                  </TableRow>
                  {isOpen
                    ? group.earlier.map((attempt) => (
                        <TableRow
                          key={attempt.id}
                          onClick={() => onOpenRun(attempt.id)}
                          className="cursor-pointer bg-muted/60"
                        >
                          <TableCell className="py-2 pl-6 pr-4">
                            <div className="flex items-center gap-1.5 text-[0.8125rem] text-muted-foreground">
                              <CornerDownRight
                                className="size-3.5 shrink-0 text-subtle-foreground"
                                aria-hidden="true"
                              />
                              <span>{attemptLabel(attempt)}</span>
                            </div>
                          </TableCell>
                          <TableCell className="px-2 py-2">
                            <div className="flex flex-col items-start gap-1">
                              <StatusBadge status={attempt.status} />
                              <TrialBadge run={attempt} />
                            </div>
                          </TableCell>
                          <TableCell className="px-4 py-2">
                            <RunOutcome run={attempt} />
                          </TableCell>
                          <TableCell className="px-4 py-2 text-[0.8125rem] text-subtle-foreground">
                            {attempt.harness ?? "–"}
                          </TableCell>
                          <TableCell
                            className={cn(STARTED_CELL, "py-2")}
                            title={formatFullTime(attempt.startedAt)}
                          >
                            {formatStarted(attempt.startedAt, now)}
                          </TableCell>
                          <TableCell className="whitespace-nowrap py-2 pl-4 pr-2 text-right tabular-nums text-muted-foreground">
                            {runDuration(attempt)}
                          </TableCell>
                          <TableCell className="px-1 py-2">
                            {openButton(
                              attempt,
                              `${work.label} ${attemptLabel(attempt).toLowerCase()}`,
                            )}
                          </TableCell>
                        </TableRow>
                      ))
                    : null}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <ul className="runs-cards overflow-hidden rounded-lg border border-border bg-card md:hidden">
        {groups.map((group) => {
          const run = group.latest;
          const work = runWorkLink(run);
          const isOpen = expanded.has(group.key);
          const showOutcome =
            hasResultLink(run) ||
            classifiedRun(run) ||
            (run.status === "in_progress"
              ? Boolean(run.step)
              : run.status === "succeeded"
                ? Boolean(partialText(run))
                : Boolean(run.outcomeReason));
          return (
            <li key={group.key} className="border-b border-border last:border-b-0">
              <div
                onClick={() => onOpenRun(run.id)}
                className="runs-card flex cursor-pointer items-center gap-2 py-3.5 pl-4 pr-2 hover:bg-hover"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="line-clamp-2 break-words font-medium [&_.ref-link]:inline! [&_.ref-link_svg]:ml-1 [&_.ref-link_svg]:inline [&_.ref-link_svg]:align-[-1px]">
                    <TicketKey label={work.label} href={work.href} />
                  </div>
                  <RunTitle run={run} search={search} />
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <StatusBadge status={run.status} />
                    <TrialBadge run={run} />
                    <span className="tabular-nums" title={formatFullTime(run.startedAt)}>
                      {formatStarted(run.startedAt, now)}
                    </span>
                    {run.finishedAt ? (
                      <span className="tabular-nums text-subtle-foreground">
                        {runDuration(run)}
                      </span>
                    ) : null}
                    {group.earlier.length > 0 ? (
                      <AttemptsToggle
                        count={group.earlier.length}
                        expanded={isOpen}
                        label={work.label}
                        onToggle={() => toggle(group.key)}
                      />
                    ) : null}
                  </div>
                  {showOutcome ? <RunOutcome run={run} wrap /> : null}
                  <div className="line-clamp-2 text-xs text-subtle-foreground [overflow-wrap:anywhere]">
                    {[runContext(run), run.harness].filter(Boolean).join(" · ")}
                  </div>
                </div>
                {openButton(run, work.label)}
              </div>
              {isOpen ? (
                <ul className="border-t border-border bg-muted/60">
                  {group.earlier.map((attempt) => (
                    <li
                      key={attempt.id}
                      onClick={() => onOpenRun(attempt.id)}
                      className="flex cursor-pointer items-center gap-2 border-b border-border/70 py-2 pl-6 pr-3 last:border-b-0 hover:bg-hover"
                    >
                      <CornerDownRight
                        className="size-3.5 shrink-0 text-subtle-foreground"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                          <span className="text-[0.8125rem]">{attemptLabel(attempt)}</span>
                          <StatusBadge status={attempt.status} />
                          <TrialBadge run={attempt} />
                          <span className="tabular-nums">
                            {formatStarted(attempt.startedAt, now)}
                          </span>
                        </div>
                        {(attempt.status !== "succeeded" && attempt.outcomeReason) ||
                        partialText(attempt) ||
                        classifiedRun(attempt) ? (
                          <RunOutcome run={attempt} wrap />
                        ) : null}
                      </div>
                      {openButton(attempt, `${work.label} ${attemptLabel(attempt).toLowerCase()}`)}
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}
