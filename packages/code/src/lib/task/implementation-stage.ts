import { parseRecordedAgentSession } from "../state/agent-session-record";
import { readImplementationReport } from "../agent/implementation-report";
import { parseRunSuggestions } from "../agent/run-suggestions";
import { loadDashboardWorkspaceConfig } from "../observability/dashboard-workspace";
import { resolveWorkspaceDir, workspaceConfigPath } from "../workspace/paths";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import {
  getActiveRunContext,
  hasRunStage,
  latestRunStage,
  recordRunStage,
  recordRunSuggestions,
  replaceRunStage,
} from "../state/run-recorder";

/** Extract the report fields and agent `durationMs` from a recorded stage's JSON detail. */
function readStageDetail(detail: string | undefined): {
  report?: string;
  briefing?: string;
  durationMs?: number;
} {
  if (!detail) return {};
  try {
    const parsed = JSON.parse(detail) as {
      report?: unknown;
      briefing?: unknown;
      durationMs?: unknown;
    };
    return {
      ...(typeof parsed.report === "string" && parsed.report.trim()
        ? { report: parsed.report }
        : {}),
      ...(typeof parsed.briefing === "string" ? { briefing: parsed.briefing } : {}),
      ...(typeof parsed.durationMs === "number" ? { durationMs: parsed.durationMs } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Parse the agent's suggestions block and store it with the run. Best-effort:
 * an invalid block is logged at debug level and ignored, never failing the run.
 */
function recordReportedSuggestions(fullReport: string | undefined): void {
  const run = getActiveRunContext();
  if (!fullReport || !run) return;
  try {
    const load = loadDashboardWorkspaceConfig(workspaceConfigPath(resolveWorkspaceDir()));
    const parsed = parseRunSuggestions(fullReport, {
      runId: run.id,
      ...(load.status === "ok" ? { knownRepos: load.config.repos.map((repo) => repo.name) } : {}),
      runRepo: process.env[WORKSPACE_REPO_ENV],
    });
    for (const note of parsed.notes) console.debug(`Run ${run.id} suggestions: ${note}`);
    recordRunSuggestions(parsed.suggestions);
  } catch (error) {
    console.debug(`Run ${run.id} suggestions ignored: ${(error as Error).message}`);
  }
}

/**
 * Record the implementation stage from this attempt's summary files, correcting
 * an early record when a later phase changed the outcome.
 *
 * The harness writes the stage before commit/verify/auto-review so an
 * interruption in those phases still leaves resumable state. Afterwards:
 *
 * - finalize writes `implementation-summary-incomplete.md` on a halt, turning
 *   the early success into a failure; or
 * - a successful verify/plan repair rewrites `implementation-summary.md`, so
 *   the early report no longer describes what was actually implemented.
 *
 * Both cases replace the single row so the dashboard and session pickup never
 * hand a stale status/report to the next agent, preserving the prior report
 * under `agentReport`.
 *
 * @param taskDir - Per-task output directory holding the summary files
 * @param implementationStartedAt - Epoch ms when the agent session started
 * @param harnessName - Display name recorded on the stage
 * @param execution - Effective model/effort for this task, when known
 */
export function recordImplementationStage(
  taskDir: string,
  implementationStartedAt: number,
  harnessName: string,
  execution: { model?: string; effort?: string } = {},
): ReturnType<typeof readImplementationReport> {
  const implementationReport = readImplementationReport(taskDir, implementationStartedAt);
  const { incomplete, report, briefing, fullReport } = implementationReport;
  recordReportedSuggestions(fullReport);

  const stage = {
    startedAt: implementationStartedAt,
    status: incomplete ? ("failed" as const) : ("succeeded" as const),
    summary: incomplete
      ? `incomplete implementation with ${harnessName}`
      : `implemented with ${harnessName}`,
    detail: {
      harness: harnessName,
      ...(execution.model === undefined ? {} : { model: execution.model }),
      ...(execution.effort === undefined ? {} : { effort: execution.effort }),
      durationMs: Date.now() - implementationStartedAt,
      ...(report === undefined ? {} : { report }),
      ...(briefing === undefined ? {} : { briefing }),
    },
  };

  const recorded = hasRunStage("implementation") ? latestRunStage("implementation") : undefined;
  if (!recorded) {
    recordRunStage("implementation", stage);
  } else {
    const {
      report: recordedReport,
      briefing: recordedBriefing,
      durationMs: recordedDuration,
    } = readStageDetail(recorded.detail);
    // A later pass can change only what lies past the excerpt.
    const reportChanged =
      report !== undefined && (report !== recordedReport || briefing !== recordedBriefing);
    if (recorded.status !== stage.status || reportChanged) {
      const session = parseRecordedAgentSession(recorded.detail);
      replaceRunStage("implementation", {
        ...stage,
        detail: {
          ...stage.detail,
          ...(session === undefined ? {} : { session }),
          // Keep the agent's own time from the early record; this pass runs
          // after verify and self-review, so its clock covers the whole run.
          ...(recordedDuration === undefined ? {} : { durationMs: recordedDuration }),
          ...(recordedReport === undefined || recordedReport === report
            ? {}
            : { agentReport: recordedReport }),
        },
      });
    }
  }

  return implementationReport;
}
