/**
 * Human-readable renderers for the read-only `devintern worker <runs|stats|...>`
 * commands. Compact by design; `--json` (see `dashboard-read-cli.ts`) is the
 * stable contract.
 */

import { describeModelRouting } from "../agent/model-routing";
import { parseTaskPrediction } from "../agent/task-prediction";
import type { RelayWorkerView } from "../relay/worker-identity";
import type {
  DashboardAutomationView,
  EnrichedLogEntry,
  AgentPrView,
  RunHarnessLogFile,
  RunRetryInfo,
  WorkerQueueStats,
  WorkerStatusView,
} from "../observability/dashboard-api";
import type { StatsMergedPrs, StatsShipped } from "../observability/dashboard-stats";
import type { OverviewResponse } from "../observability/dashboard-overview";
import { renderAgentStartFailures } from "../observability/agent-start-health";
import type { AgentStartFailureView } from "../observability/agent-start-health";
import { queuedDependencyStatus } from "../observability/queued-work";
import { openPrHoldLines, openPrLimitLines } from "../observability/open-pr-limit-status";
import type { OpenPrLimitStatus } from "../observability/open-pr-limit-status";
import { usageLimitWaitMessage } from "../state/usage-limit-waits";
import type { OpenUsageLimitWait } from "../state/usage-limit-waits";
import type { QueuedWorkResponse } from "../observability/queued-work";
import type { TaskArtifactContent, TaskArtifactFile } from "../observability/task-artifacts";
import type { HarnessLogContent } from "../observability/harness-logs";
import { hourProfile, quietestWindow } from "../state/run-activity";
import type { RunRecord, RunStageRecord } from "../state/run-recorder";
import type { RunStats } from "../state/run-stats";
import type { WorkerLogLevel, WorkerLogsResult } from "../observability/worker-logs";
import type { OpenRunSuggestions, StoredRunSuggestion } from "../state/run-suggestions";
import type { AgentUsageBreakdown } from "../state/run-agent-usage-breakdown";
import { summarizeStartupFailure } from "./lifecycle";
import { renderAgentUsage } from "./dashboard-read-usage";
import { renderPrOutcomes } from "./dashboard-read-pr-outcomes";
import { renderSplitComparisons } from "./dashboard-read-split-comparison";
import type { PrOutcomes } from "../observability/dashboard-pr-outcomes";
import type { SplitComparisons } from "../observability/dashboard-split-comparison";
import {
  formatBytes,
  formatDuration,
  formatPercent,
  formatTime,
  table,
} from "./dashboard-read-format";
import type { DailyCapStatus } from "./daily-cap";
import type { UsageStatus } from "../observability/usage-status";

function runSubject(run: RunRecord): string {
  return run.taskKey ?? run.automationId ?? (run.prNumber ? `PR #${run.prNumber}` : "-");
}

function runDuration(run: RunRecord): string {
  return run.finishedAt === undefined ? "running" : formatDuration(run.finishedAt - run.startedAt);
}

export function renderRuns(body: { runs: RunRecord[]; total: number }): string {
  if (body.runs.length === 0) return `No runs (total ${body.total}).`;
  const rows = body.runs.map((run) => [
    String(run.id),
    run.status,
    run.trial ? `${run.origin} (trial)` : run.origin,
    runSubject(run),
    run.repo ?? "-",
    formatTime(run.startedAt),
    runDuration(run),
    run.prUrl ?? run.outcomeReason ?? "",
  ]);
  return [
    table(
      ["ID", "STATUS", "ORIGIN", "SUBJECT", "REPO", "STARTED", "DURATION", "PR / OUTCOME"],
      rows,
    ),
    "",
    `Showing ${body.runs.length} of ${body.total} run(s).`,
  ].join("\n");
}

/** Stage detail is stored as a JSON string; pretty-print it when it parses. */
function formatStageDetail(detail: string): string {
  try {
    return JSON.stringify(JSON.parse(detail), null, 2);
  } catch {
    return detail;
  }
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

/** `Size:` and `Traits:` values predicted by the run's latest feasibility check. */
function predictionFields(stages: RunStageRecord[]): [string, string | undefined][] {
  const detail = stages.filter((stage) => stage.stage === "feasibility").at(-1)?.detail;
  if (!detail) return [];
  let assessment: unknown;
  try {
    assessment = JSON.parse(detail);
  } catch {
    return [];
  }
  const { size, sizeConfidence, sizeReason, traits } = parseTaskPrediction(assessment);
  const confidence = sizeConfidence ? `, ${sizeConfidence} confidence` : "";
  const reason = sizeReason ? `: ${sizeReason}` : "";
  return [
    ["Size", size && `${size} (predicted${confidence})${reason}`],
    ["Traits", traits && (traits.join(", ") || "none")],
  ];
}

export function renderRunDetail(body: {
  run: RunRecord;
  stages: RunStageRecord[];
  retry: RunRetryInfo;
  agentUsage?: AgentUsageBreakdown;
  harnessLogs: RunHarnessLogFile[];
  artifacts: TaskArtifactFile[];
}): string {
  const { run } = body;
  const fields: [string, string | number | undefined][] = [
    ["Status", run.status],
    ["Origin", run.origin],
    ["Trial", run.trial ? "yes (nothing was published)" : undefined],
    ["Task", run.taskKey],
    ["Automation", run.automationId],
    ["Attempt", run.attempt],
    ["Repo", run.repo],
    ["Team", run.team],
    ["Harness", run.harness],
    ["Model", run.modelRouting && describeModelRouting(run.modelRouting)],
    ["Branch", run.branch],
    ["PR", run.prUrl],
    ["Ticket", run.ticketUrl],
    ["Started", formatTime(run.startedAt)],
    ["Finished", run.finishedAt === undefined ? undefined : formatTime(run.finishedAt)],
    ["Duration", runDuration(run)],
    ["Step", run.step ? `${run.step}${run.stepActive ? " (active)" : ""}` : undefined],
    ["Outcome", run.outcomeReason],
    ...predictionFields(body.stages),
  ];
  const lines = [`Run ${run.id}`];
  for (const [label, value] of fields) {
    if (value !== undefined && value !== "") lines.push(`  ${`${label}:`.padEnd(12)}${value}`);
  }
  lines.push("", `Stages (${body.stages.length}):`);
  for (const stage of body.stages) {
    lines.push(
      `  ${formatTime(stage.createdAt)}  ${stage.stage} [${stage.status}]${stage.summary ? ` ${stage.summary}` : ""}`,
    );
    if (stage.detail) lines.push(indent(formatStageDetail(stage.detail), "      "));
  }
  lines.push(...renderAgentUsage(body.agentUsage));
  const retry = body.retry;
  lines.push(
    "",
    `Retry: ${retry.eligible ? `eligible (${retry.kind ?? "task"})` : `not eligible${retry.reason ? ` (${retry.reason})` : ""}`}`,
  );
  for (const entry of retry.audit) {
    lines.push(
      `  ${formatTime(entry.createdAt)}  ${entry.action} by ${entry.actor}${entry.message ? `: ${entry.message}` : ""}`,
    );
  }
  lines.push("", `Harness logs (${body.harnessLogs.length}):`);
  for (const log of body.harnessLogs) lines.push(`  ${harnessLogLine(log)}`);
  lines.push("", `Artifacts (${body.artifacts.length}):`);
  for (const artifact of body.artifacts) lines.push(`  ${artifactLine(artifact)}`);
  return lines.join("\n");
}

function harnessLogLine(log: RunHarnessLogFile): string {
  const attempt = log.attempt === undefined ? "" : ` attempt ${log.attempt}`;
  return `${log.name}  ${formatBytes(log.size)}  ${formatTime(log.modifiedAt)}${attempt}`;
}

function artifactLine(artifact: TaskArtifactFile): string {
  return `${artifact.id}  ${artifact.name}  ${formatBytes(artifact.size)}  ${artifact.step}${artifact.available ? "" : "  (unavailable)"}`;
}

export function renderHarnessLogs(body: { harnessLogs: RunHarnessLogFile[] }): string {
  if (body.harnessLogs.length === 0) return "No harness logs for this run.";
  return body.harnessLogs.map(harnessLogLine).join("\n");
}

export function renderHarnessLog(body: HarnessLogContent): string {
  const note = body.truncated ? `(tail of ${formatBytes(body.totalBytes)})\n` : "";
  return `${note}${body.content}`;
}

export function renderRunSuggestions(body: { suggestions: StoredRunSuggestion[] }): string {
  if (body.suggestions.length === 0) return "No suggestions for this run.";
  return body.suggestions
    .map((item) => {
      const where = item.repo ? ` repo=${item.repo}` : "";
      const task = item.taskKey ? ` task=${item.taskKey}` : "";
      return `${item.id}  [${item.kind}] ${item.status}${where}${task}  ${item.title}`;
    })
    .join("\n");
}

export function renderOpenSuggestions(body: OpenRunSuggestions): string {
  if (body.suggestions.length === 0) return `No open suggestions (total ${body.total}).`;
  const rows = body.suggestions.map((item) => [
    item.id,
    item.kind,
    item.repo ?? "-",
    item.automationId ?? "-",
    formatDuration(Date.now() - item.startedAt),
    item.title,
  ]);
  return [
    table(["ID", "KIND", "REPO", "AUTOMATION", "AGE", "TITLE"], rows),
    "",
    `Showing ${body.suggestions.length} of ${body.total} open suggestion(s).`,
  ].join("\n");
}

export function renderArtifacts(body: { artifacts: TaskArtifactFile[] }): string {
  if (body.artifacts.length === 0) return "No artifacts for this run.";
  return body.artifacts.map(artifactLine).join("\n");
}

export function renderArtifact(body: TaskArtifactContent): string {
  if (body.content === null)
    return `${body.name}: binary content (${formatBytes(body.totalBytes)})`;
  const note = body.truncated ? `(first part of ${formatBytes(body.totalBytes)})\n` : "";
  return `${note}${body.content}`;
}

/** Auto-merge gate outcomes in operator terms; null when the window has no auto-merge runs. */
function autoMergeLine(stats: RunStats): string | null {
  if ((stats.byOrigin.auto_merge ?? 0) === 0) return null;
  const counts = stats.byOriginStatus?.auto_merge;
  if (!counts) return null;
  const parts = [`${counts.succeeded} merged`, `${counts.escalated} left for review`];
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  if (counts.abandoned > 0) parts.push(`${counts.abandoned} abandoned`);
  return `Auto-merge:       ${parts.join(", ")}`;
}

/**
 * One line for the deduplicated shipped metric, e.g.
 * `Shipped: 30 (23 PRs merged, 4 teammate PRs auto-merged, 3 automation runs)`.
 * `autoMerged` (a subset of the merged PRs) is left to `--json`.
 */
function shippedLine(shipped: StatsShipped): string {
  const plural = (count: number, one: string, many: string) =>
    `${count} ${count === 1 ? one : many}`;
  const parts = [
    `${plural(shipped.mergedPrs, "PR", "PRs")} merged`,
    `${plural(shipped.teamPrsAutoMerged, "teammate PR", "teammate PRs")} auto-merged`,
    plural(shipped.automationRuns, "automation run", "automation runs"),
  ];
  return `Shipped:          ${shipped.total} (${parts.join(", ")})`;
}

export function renderStats(body: {
  window: string;
  stats:
    | (RunStats &
        Partial<StatsMergedPrs> & {
          shipped?: StatsShipped;
          agentUsage?: AgentUsageBreakdown;
          prOutcomes?: PrOutcomes;
          splitComparisons?: SplitComparisons;
        })
    | null;
}): string {
  const { stats } = body;
  if (!stats) return `No run statistics (window ${body.window}).`;
  const byStatus = Object.entries(stats.totals.byStatus)
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${status} ${count}`)
    .join(", ");
  const byOrigin = Object.entries(stats.byOrigin)
    .filter(([, count]) => count > 0)
    .map(([origin, count]) => `${origin} ${count}`)
    .join(", ");
  const lines = [
    `Window:           ${body.window}`,
    `Runs:             ${stats.totals.runs}${byStatus ? ` (${byStatus})` : ""}`,
    `PRs merged:       ${stats.mergedPrs ?? 0}`,
  ];
  if (stats.shipped) lines.push(shippedLine(stats.shipped));
  lines.push(
    `Success rate:     ${formatPercent(stats.successRate)} (excludes auto-merge)`,
    `Escalation rate:  ${formatPercent(stats.escalationRate)} (excludes auto-merge)`,
  );
  const autoMerge = autoMergeLine(stats);
  if (autoMerge) lines.push(autoMerge);
  const interrupted = stats.interruptedByStop ?? 0;
  if (interrupted > 0) {
    lines.push(
      `Interrupted:      ${interrupted} ${interrupted === 1 ? "run" : "runs"} by a worker stop (resumed separately, excluded from rates)`,
    );
  }
  lines.push(
    `Median duration:  ${formatDuration(stats.medianDurationMs)} (succeeded runs with a PR, excludes auto-merge)`,
  );
  if (byOrigin) lines.push(`By origin:        ${byOrigin}`);
  lines.push(...renderActivity(stats));
  if (stats.byHarness.length > 0) {
    lines.push(
      "",
      table(
        ["HARNESS", "RUNS", "SUCCEEDED", "FAILED", "ESCALATED", "MEDIAN"],
        stats.byHarness.map((row) => [
          row.harness,
          String(row.runs),
          String(row.succeeded),
          String(row.failed),
          String(row.escalated),
          formatDuration(row.medianDurationMs),
        ]),
      ),
    );
  }
  lines.push(...renderPrOutcomes(stats.prOutcomes));
  lines.push(...renderSplitComparisons(stats.splitComparisons));
  lines.push(...renderAgentUsage(stats.agentUsage));
  return lines.join("\n");
}

function formatHour(hour: number): string {
  return `${String(hour % 24).padStart(2, "0")}:00`;
}

/** Hour-of-day summary: busiest pickup hours and the quietest 4-hour block of agent time. */
function renderActivity(stats: RunStats): string[] {
  const { activity } = stats;
  if (activity.cells.length === 0) return [];
  const starts = hourProfile(activity, "starts");
  const busiest = starts
    .map((count, hour) => ({ count, hour }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count || a.hour - b.hour)
    .slice(0, 3)
    .map((entry) => `${formatHour(entry.hour)} (${entry.count})`)
    .join(", ");
  const busy = hourProfile(activity, "busyMs");
  const totalBusy = busy.reduce((sum, ms) => sum + ms, 0);
  const quiet = quietestWindow(busy, 4);
  const share = totalBusy > 0 ? formatPercent(quiet.total / totalBusy) : "0%";
  const idle = busy.filter((ms) => ms === 0).length;
  return [
    `Busiest pickups:  ${busiest || "-"} (${activity.timezone})`,
    `Quietest 4h:      ${formatHour(quiet.startHour)}–${formatHour(quiet.startHour + 4)} (${share} of agent time)`,
    `Idle hours:       ${idle} of 24 with no agent time`,
  ];
}

export function renderAutomations(body: { automations: DashboardAutomationView[] }): string {
  if (body.automations.length === 0) return "No automations configured.";
  return table(
    ["ID", "KIND", "ENABLED", "SCHEDULE", "REPO", "NEXT DUE", "LAST RUN"],
    body.automations.map((automation) => [
      automation.id,
      automation.kind,
      automation.enabled ? "yes" : "no",
      automation.schedule ?? "-",
      automation.repo ?? "-",
      formatTime(automation.nextDueAt),
      automation.lastRun
        ? `#${automation.lastRun.id} ${automation.lastRun.status} ${formatTime(automation.lastRun.startedAt)}`
        : "-",
    ]),
  );
}

export function renderPrs(body: { prs: AgentPrView[] }): string {
  if (body.prs.length === 0) return "No open agent PRs.";
  return table(
    ["REPO", "PR", "TASK", "UPDATED", "URL"],
    body.prs.map((pr) => [
      pr.repo,
      `#${pr.prNumber}`,
      pr.taskKey ?? "-",
      formatTime(pr.updatedAt),
      pr.prUrl,
    ]),
  );
}

export function renderMergedPrs(body: { prs: AgentPrView[] }): string {
  if (body.prs.length === 0) return "No merged agent PRs recorded.";
  return table(
    ["REPO", "PR", "TASK", "MERGED", "URL"],
    body.prs.map((pr) => [
      pr.repo,
      `#${pr.prNumber}`,
      pr.taskKey ?? "-",
      pr.mergedAt !== undefined ? formatTime(pr.mergedAt) : "-",
      pr.prUrl,
    ]),
  );
}

/** Start-failure section shared by `worker queue` and `worker status` (blank line first). */
function agentStartSection(failures: AgentStartFailureView[] | undefined): string[] {
  const lines = renderAgentStartFailures(failures ?? [], formatTime);
  return lines.length > 0 ? ["", ...lines] : [];
}

/** Tasks waiting out a usage limit, for `worker queue` and `worker status` (blank line first). */
function usageLimitSection(
  waits: readonly { taskKey?: string; harness: string; until: number }[],
): string[] {
  if (waits.length === 0) return [];
  return [
    "",
    "Waiting for a usage limit to reset:",
    ...waits.map((wait) => `  ${wait.taskKey ?? "-"}  ${usageLimitWaitMessage(wait)}`),
  ];
}

export function renderQueue(body: QueuedWorkResponse): string {
  const waits = body.items.flatMap((item) =>
    item.usageLimitWait ? [{ taskKey: item.taskKey, ...item.usageLimitWait }] : [],
  );
  const cancelled = [
    ...openPrHoldLines(body.items),
    ...usageLimitSection(waits),
    ...agentStartSection(body.agentStartFailures),
    ...renderCancelled(body),
  ];
  if (body.items.length === 0) return ["Nothing queued.", ...cancelled].join("\n");
  return [
    table(
      ["KIND", "SUBJECT", "REPO", "QUEUED", "TITLE", "EDITS", "DEPENDENCIES"],
      body.items.map((item) => [
        item.kind,
        item.taskKey ?? item.automationId ?? (item.prNumber ? `PR #${item.prNumber}` : "-"),
        item.repo ?? "-",
        formatTime(item.createdAt),
        item.title,
        item.editCount ? `edited ${item.editCount}x` : "-",
        queuedDependencyStatus(item) ?? "-",
      ]),
    ),
    "",
    `${body.items.length} shown, ${body.total} queued in total.`,
    ...cancelled,
  ].join("\n");
}

/** Recently cancelled ad-hoc tasks (audit trail), or nothing when there are none. */
function renderCancelled(body: QueuedWorkResponse): string[] {
  const cancelled = body.cancelled ?? [];
  if (cancelled.length === 0) return [];
  return [
    "",
    "Recently cancelled:",
    table(
      ["TASK", "REPO", "CANCELLED", "BY", "TITLE", "EDITS", "REASON"],
      cancelled.map((item) => [
        item.taskKey,
        item.repo,
        item.cancelledAt !== undefined ? formatTime(item.cancelledAt) : "-",
        item.cancelledBy ?? "-",
        item.title,
        item.editCount ? `edited ${item.editCount}x` : "-",
        item.cancelReason ?? "-",
      ]),
    ),
  ];
}

function workerLine(worker: WorkerStatusView): string {
  const pid = worker.pid === undefined ? "" : ` (pid ${worker.pid})`;
  const since = worker.startedAt ? ` since ${worker.startedAt}` : "";
  if (worker.reason === "pid-namespace") {
    return `${worker.status} (cannot verify from this sandbox${worker.pid === undefined ? "" : `; pid ${worker.pid}`})${since}`;
  }
  const exit = worker.lastExit;
  if (worker.status === "stopped" && exit) {
    if (exit.outcome === "stopped") return `stopped (clean stop at ${exit.at})`;
    const reason = summarizeStartupFailure(exit.message) ?? "see the worker log";
    return `stopped (failed to start at ${exit.at}: ${reason})`;
  }
  return `${worker.status}${pid}${since}`;
}

export function renderStatus(body: {
  worker: WorkerStatusView;
  queue: WorkerQueueStats;
  agentPrs: { open: number; closed: number };
  cursors: { source: string; cursorValue: string; updatedAt: number }[];
  dbPath: string;
  dbMissing: boolean;
  relay?: RelayWorkerView | null;
  agentStartFailures?: AgentStartFailureView[];
  dailyCap?: DailyCapStatus;
  openPrLimits?: OpenPrLimitStatus[];
  usageLimitWaits?: OpenUsageLimitWait[];
  usage?: UsageStatus;
}): string {
  const { queue } = body;
  const lines = [
    `Worker:     ${workerLine(body.worker)}`,
    ...relayStatusLines(body.relay),
    `Database:   ${body.dbPath}${body.dbMissing ? " (missing)" : ""}`,
    `Webhooks:   ${queue.pending} pending, ${queue.processing} processing, ${queue.failed} failed`,
    `Ad-hoc:     ${queue.injected.pending} pending, ${queue.injected.running} running`,
    `Retries:    ${queue.retries.pending} pending, ${queue.retries.running} running`,
    `Agent PRs:  ${body.agentPrs.open} open, ${body.agentPrs.closed} closed`,
    ...dailyCapLines(body.dailyCap),
    ...openPrLimitLines(body.openPrLimits),
    ...usageLimitSection(body.usageLimitWaits ?? []),
    ...harnessUsageLines(body.usage),
    ...agentStartSection(body.agentStartFailures),
  ];
  if (body.cursors.length > 0) {
    lines.push("", "Poll cursors:");
    for (const cursor of body.cursors) {
      lines.push(`  ${cursor.source}  updated ${formatTime(cursor.updatedAt)}`);
    }
  }
  return lines.join("\n");
}

/** `Harness:` lines for `worker status`: open limits, with unconfirmed short windows named. */
function harnessUsageLines(usage: UsageStatus | undefined): string[] {
  if (!usage) return [];
  return usage.harnesses.flatMap((harness) => {
    const lines: string[] = [];
    if (harness.limited) {
      lines.push(
        harness.unconfirmed && harness.recheckAt
          ? `Harness:    ${harness.name} usage limit unconfirmed (rechecking at ${harness.recheckAt})`
          : `Harness:    ${harness.name} usage-limited until ${harness.limitedUntil}`,
      );
    }
    if (harness.quota) {
      lines.push(`Harness:    ${harness.name}: ${harness.quota.summary}`);
    }
    return lines;
  });
}

/** `Daily cap:` line for `worker status`, when a per-day cap is configured. */
function dailyCapLines(cap: DailyCapStatus | undefined): string[] {
  if (!cap) return [];
  const parts: string[] = [];
  if (cap.maxRunsPerDay !== undefined) parts.push(`${cap.runs}/${cap.maxRunsPerDay} runs`);
  if (cap.maxAgentMinutesPerDay !== undefined) {
    parts.push(`${cap.agentMinutes}/${cap.maxAgentMinutesPerDay} agent minutes`);
  }
  const line = `Daily cap:  ${parts.join(", ")} today`;
  return cap.reached ? [line, `            ⏸️  ${cap.reached}`] : [line];
}

/** `Relay:` line (and conflict lines) for `worker status`. */
function relayStatusLines(relay: RelayWorkerView | null | undefined): string[] {
  if (!relay) return [];
  const owned =
    relay.owned.length === 0
      ? "owns nothing yet"
      : `owns ${relay.owned.map((ref) => (ref.team ? `${ref.key} (team ${ref.team})` : ref.key)).join(", ")}`;
  return [
    `Relay:      ${relay.label} (${relay.workerId}), ${owned}`,
    ...relay.conflicts.map(
      (conflict) =>
        `            ⚠️  ${conflict.key} is served by "${conflict.ownerLabel}" (last seen ${conflict.lastSeenAt})`,
    ),
  ];
}

export function renderOverview(body: OverviewResponse): string {
  const lines = [
    `Worker:   ${workerLine(body.worker)}`,
    `Config:   ${body.config.path} (${body.config.status}${body.config.error ? `: ${body.config.error}` : ""})`,
  ];
  // Nested sections vary by workspace; print them as JSON rather than guess a layout.
  for (const [label, value] of [
    ["Capacity", body.capacity],
    ["Harnesses", body.harnesses],
    ["Trackers", body.trackers],
  ] as const) {
    lines.push("", `${label}:`, indent(JSON.stringify(value, null, 2), "  "));
  }
  return lines.join("\n");
}

/** What an empty `worker logs` result is missing, by `--level` (same words as the dashboard). */
const EMPTY_LOG_NOUNS: Record<WorkerLogLevel | "all", string> = {
  all: "entries",
  info: "info lines",
  warn: "warnings",
  error: "errors",
};

export function renderLogs(
  body: Omit<WorkerLogsResult, "entries"> & { entries: EnrichedLogEntry[] },
  level: WorkerLogLevel | "all" = "all",
): string {
  if (!body.available) {
    return `No worker log files found (looked in: ${body.sources.map((source) => source.path).join(", ") || "-"}).`;
  }
  // An unreadable file must not pass for a log without errors.
  const unreadable = body.sources
    .filter((source) => source.error)
    .map((source) => `Could not read ${source.path}: ${source.error}`);
  if (body.entries.length === 0) {
    // Nor must a partly read one.
    const unread = body.truncated ? ["(older entries were not read)"] : [];
    return [`No ${EMPTY_LOG_NOUNS[level]} in the recent log.`, ...unread, ...unreadable].join("\n");
  }
  const lines = body.entries.map((entry) => {
    const run = entry.runId === undefined ? "" : ` [run ${entry.runId}]`;
    return `${formatTime(entry.timestamp)}  ${entry.level.padEnd(5)} ${entry.message}${run}`;
  });
  if (body.truncated) lines.unshift("(older entries omitted)");
  return [...lines, ...unreadable].join("\n");
}
