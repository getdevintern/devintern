/**
 * The structured result of a settled ad-hoc task (`worker add --wait --json`,
 * `worker wait --json`, `worker task show --json`, `GET /api/tasks/:key`).
 *
 * A delegating agent reads this instead of scraping logs or asking the code
 * host: the outcome, the PR it opened or updated, the reviewer briefing's
 * "Why" and "What changed", the requirements left for outside the repository,
 * the verification caveats the delivery summary
 * lifts to the top, and the run's timing. Everything comes from what the
 * worker already recorded in `queue.db` (the run row, its implementation
 * stage, and the agent PR registry); building it never calls the network.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { deliveredVerificationCaveats } from "../agent/delivery-summary";
import { IMPLEMENTATION_REPORT_EXCERPT_LENGTH } from "../agent/implementation-report";
import { extractImplementationSummary } from "../agent/implementation-summary";
import { remainingRequirements } from "../agent/verify-scope";
import { replyTaskStep } from "../cli/error-codes";
import type { StepContext } from "../cli/error-codes";
import { parseSummary } from "../code-host/pr-body";
import type { NextStep } from "../observability/readiness-json";
import type { InjectedTask } from "../state/injected-tasks";
import { RunStore } from "../state/run-recorder";
import type { RunRecord, RunStageRecord } from "../state/run-recorder";
import { configureSqliteConnection } from "../state/sqlite";
import { dashboardUrlFor } from "../worker/service-report";
import { loadWorkspaceConfig } from "./config";
import { injectedRunScope } from "./injected-task-runs";
import { workspaceConfigPath } from "./paths";

/** How a settled ad-hoc task ended. */
export type DelegatedTaskOutcome =
  | "pr_opened"
  | "pr_updated"
  /** The run pushed its branch but opened no PR (e.g. no code host). */
  | "branch_pushed"
  | "no_changes"
  | "failed"
  | "cancelled";

/** PR state as last recorded by the worker (no code-host call). */
export type DelegatedPrState = "open" | "merged" | "closed";

/** Longest `summary` served; longer briefings are cut and flagged. */
export const MAX_RESULT_SUMMARY_CHARS = 2_000;

/** The `error` a failed task reports when its row carries no message. */
export const DEFAULT_TASK_FAILURE_ERROR = "task pipeline did not complete cleanly";

/** Structured result of a settled ad-hoc task; every field but `outcome` is optional. */
export interface DelegatedTaskResult {
  outcome: DelegatedTaskOutcome;
  prUrl?: string;
  prNumber?: number;
  prState?: DelegatedPrState;
  branch?: string;
  baseBranch?: string;
  /** The briefing's "Why" and "What changed", at most {@link MAX_RESULT_SUMMARY_CHARS}. */
  summary?: string;
  summaryTruncated?: boolean;
  /** Requirements the PR does not meet because they belong outside the repo; omitted when none. */
  remainingWork?: string[];
  /** Checks that could not run or were bypassed; empty when none. */
  verification: string[];
  runId?: number;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  harness?: string;
  model?: string;
  /** Dashboard page of the run, when the dashboard is enabled. */
  dashboardUrl?: string;
  /** Why the task failed (the same text `--wait --json` reports as `error`). */
  error?: string;
  /** Why the run was handed back to a person (blocked or escalated). */
  stopReason?: string;
  /** How to answer a run that was handed back; set with {@link stopReason}. */
  nextSteps?: NextStep[];
}

/** The settled task facts the result is built from. */
export type SettledTaskFacts = Pick<InjectedTask, "status"> &
  Partial<Pick<InjectedTask, "message" | "startedAt">>;

/** Inputs of {@link buildDelegatedTaskResult}; all run data is optional. */
export interface DelegatedTaskResultInput {
  task: SettledTaskFacts;
  /** The run of the task's latest claim, when one was recorded. */
  run?: RunRecord;
  /** The run's stages (the implementation stage carries the report and model). */
  stages?: readonly RunStageRecord[];
  /** Whether an earlier run of the task already recorded the same PR. */
  prExistedBefore?: boolean;
  prState?: DelegatedPrState;
  baseBranch?: string;
  /** Dashboard base URL (`http://localhost:<port>`), or null/undefined when off. */
  dashboardBaseUrl?: string | null;
  /** Workspace the next steps name; without it none are given. */
  steps?: StepContext;
}

interface ImplementationDetail {
  report?: string;
  /** The whole final briefing, when `report` was cut. */
  briefing?: string;
  model?: string;
}

/**
 * The latest implementation stage's report and model. On a delivered run the
 * report is the merged briefing, auto-review fix passes included: the harness
 * writes the stage before auto-review, and the pipeline re-records it from
 * `implementation-summary.md` after delivery (`recordImplementationStage`).
 */
function implementationDetail(stages: readonly RunStageRecord[]): ImplementationDetail {
  for (let i = stages.length - 1; i >= 0; i--) {
    const stage = stages[i];
    if (stage.stage !== "implementation" || !stage.detail) continue;
    try {
      const parsed = JSON.parse(stage.detail) as {
        report?: unknown;
        briefing?: unknown;
        model?: unknown;
      };
      return {
        ...(typeof parsed.report === "string" && parsed.report.trim()
          ? { report: parsed.report }
          : {}),
        ...(typeof parsed.briefing === "string" && parsed.briefing.trim()
          ? { briefing: parsed.briefing }
          : {}),
        ...(typeof parsed.model === "string" && parsed.model ? { model: parsed.model } : {}),
      };
    } catch {
      return {};
    }
  }
  return {};
}

/** Cut text to `max` characters on a line or word boundary where possible. */
function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const room = max - 1;
  const slice = text.slice(0, room);
  const boundary = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const cut = boundary > room * 0.6 ? slice.slice(0, boundary) : slice;
  return { text: `${cut.trimEnd()}…`, truncated: true };
}

/** "Why" plus "What changed" of a report, its remaining work, and verification caveats. */
function summarizeReport(
  report: string | undefined,
  branchPublished: boolean,
): {
  summary?: string;
  summaryTruncated?: boolean;
  remainingWork?: string[];
  verification: string[];
} {
  if (!report) return { verification: [] };
  const { sections, remainingWork } = parseSummary(extractImplementationSummary(report));
  const parts = [
    sections.why ? `## Why\n${sections.why}` : "",
    sections["what-changed"] ? `## What changed\n${sections["what-changed"]}` : "",
  ].filter(Boolean);
  const verification = deliveredVerificationCaveats(sections.verification, { branchPublished });
  const requirements = remainingRequirements(remainingWork);
  const rest = {
    ...(requirements.length > 0 ? { remainingWork: requirements } : {}),
    verification,
  };
  if (parts.length === 0) return rest;
  const { text, truncated } = truncate(parts.join("\n\n"), MAX_RESULT_SUMMARY_CHARS);
  return { summary: text, ...(truncated ? { summaryTruncated: true } : {}), ...rest };
}

function outcomeOf(input: DelegatedTaskResultInput): {
  outcome: DelegatedTaskOutcome;
  error?: string;
} {
  const { task, run } = input;
  if (task.status === "cancelled") return { outcome: "cancelled" };
  if (task.status === "failed") {
    return { outcome: "failed", error: task.message ?? DEFAULT_TASK_FAILURE_ERROR };
  }
  if (run?.prFailure) {
    // The run pushed a branch but could not open its PR: nothing reached review.
    return { outcome: "failed", error: `PR creation failed: ${run.prFailure}` };
  }
  if (run?.prUrl) return { outcome: input.prExistedBefore ? "pr_updated" : "pr_opened" };
  // The delivery stage is recorded only after a successful push.
  const pushed = (input.stages ?? []).some(
    (stage) => stage.stage === "delivery" && stage.status === "succeeded",
  );
  return { outcome: pushed ? "branch_pushed" : "no_changes" };
}

function runFields(run: RunRecord, dashboardBaseUrl: string | null | undefined) {
  return {
    ...(run.prUrl ? { prUrl: run.prUrl } : {}),
    ...(run.prNumber !== undefined ? { prNumber: run.prNumber } : {}),
    ...(run.branch ? { branch: run.branch } : {}),
    runId: run.id,
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined
      ? { finishedAt: run.finishedAt, durationMs: Math.max(0, run.finishedAt - run.startedAt) }
      : {}),
    ...(run.harness ? { harness: run.harness } : {}),
    ...(dashboardBaseUrl
      ? { dashboardUrl: `${dashboardBaseUrl.replace(/\/+$/, "")}/#/runs/${run.id}` }
      : {}),
  };
}

/** Why a run was handed back, and how a person answers it. */
function handedBackFields(
  input: DelegatedTaskResultInput,
): Pick<DelegatedTaskResult, "stopReason" | "nextSteps"> {
  const { run, task, steps } = input;
  // A failed or cancelled row reports its own error and next steps.
  if (task.status !== "done" || run?.status !== "escalated") return {};
  return {
    stopReason: run.outcomeReason ?? "handed back to a human",
    ...(steps && run.taskKey ? { nextSteps: [replyTaskStep(steps, run.taskKey)] } : {}),
  };
}

/**
 * Build the result of a settled task from recorded facts. Pure: no I/O.
 *
 * @param input - The settled row, its claim's run and stages, and PR facts
 */
export function buildDelegatedTaskResult(input: DelegatedTaskResultInput): DelegatedTaskResult {
  const { outcome, error } = outcomeOf(input);
  const run = input.run;
  const detail = implementationDetail(input.stages ?? []);
  const { summary, summaryTruncated, remainingWork, verification } = summarizeReport(
    detail.report,
    outcome === "pr_opened" || outcome === "pr_updated" || outcome === "branch_pushed",
  );
  return {
    outcome,
    ...(run ? runFields(run, input.dashboardBaseUrl) : {}),
    ...(run?.prUrl && input.prState ? { prState: input.prState } : {}),
    ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
    ...(summary ? { summary } : {}),
    ...(summaryTruncated ? { summaryTruncated } : {}),
    ...(remainingWork ? { remainingWork } : {}),
    verification,
    ...(detail.model ? { model: detail.model } : {}),
    ...(error ? { error } : {}),
    ...handedBackFields(input),
  };
}

/** Recorded state of a PR in the agent PR registry, or undefined when unknown. */
function readPrState(dbPath: string, prUrl: string): DelegatedPrState | undefined {
  if (!existsSync(dbPath)) return undefined;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    const row = db
      .query(
        "SELECT state, close_reason, merged_at FROM agent_prs WHERE web_url = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(prUrl) as { state?: unknown; close_reason?: unknown; merged_at?: unknown } | null;
    if (!row) return undefined;
    if (row.state === "open") return "open";
    if (row.state !== "closed") return undefined;
    return row.close_reason === "merged" || typeof row.merged_at === "number" ? "merged" : "closed";
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

/** The row fields that identify a task's runs. */
type TaskRunRow = SettledTaskFacts & Pick<InjectedTask, "taskKey" | "repo"> & Partial<InjectedTask>;

/** Options of {@link readDelegatedTaskResult}. */
export interface ReadTaskResultOptions {
  /** Dashboard base URL, or null when the dashboard is off. */
  dashboardBaseUrl?: string | null;
  /** The repo's configured default branch (the PR base unless stacked). */
  defaultBranch?: string;
  /** Workspace the next steps name. */
  steps?: StepContext;
}

/**
 * Read the dashboard address and a repo's default branch from the workspace
 * config, for {@link readDelegatedTaskResult}. Best-effort: an unreadable
 * config leaves both unset.
 *
 * @param workspaceDir - Workspace home
 * @param repo - `[[repos]]` name of the task
 */
export function taskResultOptions(workspaceDir: string, repo: string): ReadTaskResultOptions {
  let defaultBranch: string | undefined;
  try {
    const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    defaultBranch = config.repos.find((entry) => entry.name === repo)?.defaultBranch;
  } catch {
    defaultBranch = undefined;
  }
  return {
    dashboardBaseUrl: dashboardUrlFor(workspaceDir),
    steps: { workspaceDir, configPath: workspaceConfigPath(workspaceDir) },
    ...(defaultBranch ? { defaultBranch } : {}),
  };
}

/**
 * The latest claim's run: the newest scoped run that started after the row was
 * claimed. An older run belongs to a previous occurrence of the key.
 */
function claimRun(runs: readonly RunRecord[], task: SettledTaskFacts): RunRecord | undefined {
  const latest = runs[0];
  if (!latest || task.startedAt === undefined) return undefined;
  return latest.startedAt >= task.startedAt ? latest : undefined;
}

/** The task's runs, newest first, and the run of its latest claim. */
function taskRuns(store: RunStore, task: TaskRunRow): { runs: RunRecord[]; run?: RunRecord } {
  const scope = injectedRunScope(task);
  const runs = store
    .listRuns({ taskKey: task.taskKey, limit: 50, offset: 0 })
    .filter((run) => run.origin === scope.origin && run.repo === scope.repo);
  return { runs, run: claimRun(runs, task) };
}

/**
 * The whole implementation report of a task's latest claim, "Verification"
 * included, for a reader that judges the work (not the short `summary` of
 * {@link readDelegatedTaskResult}). Any part that was not recorded is named in
 * the text. Undefined when the run left no report.
 *
 * @param dbPath - Workspace `queue.db`
 * @param task - The settled row
 */
export function readTaskImplementationReport(dbPath: string, task: TaskRunRow): string | undefined {
  let store: RunStore | undefined;
  try {
    store = new RunStore(dbPath, { readonly: true });
    const { run } = taskRuns(store, task);
    if (!run) return undefined;
    const { report, briefing } = implementationDetail(store.listStages(run.id));
    if (briefing) return briefing;
    // Rows recorded before briefings were kept hold the cut excerpt alone.
    return report && report.length >= IMPLEMENTATION_REPORT_EXCERPT_LENGTH
      ? `${report}\n\n[Only the first ${IMPLEMENTATION_REPORT_EXCERPT_LENGTH} characters of this report were recorded]`
      : report;
  } catch {
    return undefined;
  } finally {
    store?.close();
  }
}

/**
 * Read the result of a settled ad-hoc task from the workspace database.
 * Best-effort: an unreadable run history yields a result with only the
 * outcome (and `error` for failures). Never calls the network.
 *
 * @param dbPath - Workspace `queue.db`
 * @param task - The settled row (or a pruned row's retained outcome)
 * @param options - Dashboard and base branch facts from the workspace config
 */
export function readDelegatedTaskResult(
  dbPath: string,
  task: TaskRunRow,
  options: ReadTaskResultOptions = {},
): DelegatedTaskResult {
  let store: RunStore | undefined;
  const input: DelegatedTaskResultInput = {
    task,
    dashboardBaseUrl: options.dashboardBaseUrl,
    steps: options.steps,
  };
  try {
    store = new RunStore(dbPath, { readonly: true });
    const { runs, run } = taskRuns(store, task);
    if (run) {
      input.run = run;
      input.stages = store.listStages(run.id);
      if (run.prUrl) {
        input.prExistedBefore = runs.some(
          (earlier) => earlier.id !== run.id && earlier.prUrl === run.prUrl,
        );
        input.prState = readPrState(dbPath, run.prUrl);
      }
      input.baseBranch = stackedBaseBranch(store, task) ?? options.defaultBranch;
    }
  } catch {
    // A missing or unreadable run history still reports the outcome.
  } finally {
    store?.close();
  }
  return buildDelegatedTaskResult(input);
}

/** Branch of the dependency a stacked task was based on, when recorded. */
function stackedBaseBranch(store: RunStore, task: Partial<InjectedTask>): string | undefined {
  if (!task.stackedOn || !task.repo) return undefined;
  const repo = task.repo;
  return store
    .listRuns({ taskKey: task.stackedOn, limit: 10, offset: 0 })
    .find((run) => run.repo === repo && run.branch)?.branch;
}

const OUTCOME_LABELS: Record<DelegatedTaskOutcome, string> = {
  pr_opened: "PR opened",
  pr_updated: "PR updated",
  branch_pushed: "branch pushed (no PR)",
  no_changes: "no changes",
  failed: "failed",
  cancelled: "cancelled",
};

/** `1h 2m`, `4m 12s`, or `9s`. */
function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/**
 * The short human block for a result: the outcome, the PR link, remaining work
 * and verification caveats when any, and the duration. Indented to sit under a status line.
 *
 * @param result - A settled task's result
 */
export function formatTaskResultLines(result: DelegatedTaskResult): string[] {
  const pr = result.prUrl
    ? ` — ${result.prUrl}${result.prState && result.prState !== "open" ? ` (${result.prState})` : ""}`
    : result.branch && result.outcome !== "no_changes"
      ? ` — branch ${result.branch}`
      : "";
  const lines = [`   Outcome: ${OUTCOME_LABELS[result.outcome]}${pr}`];
  if (result.stopReason) lines.push(`   Handed back: ${result.stopReason}`);
  for (const step of result.nextSteps ?? []) lines.push(`   Next: ${step.message}`);
  if (result.remainingWork) {
    lines.push("   Not fully resolved, remaining work outside this repository:");
    for (const item of result.remainingWork) lines.push(`     - ${item}`);
  }
  if (result.verification.length > 0) {
    lines.push("   Verification caveats:");
    for (const caveat of result.verification) lines.push(`     - ${caveat}`);
  }
  if (result.durationMs !== undefined)
    lines.push(`   Duration: ${formatDuration(result.durationMs)}`);
  if (result.dashboardUrl) lines.push(`   Run: ${result.dashboardUrl}`);
  return lines;
}
