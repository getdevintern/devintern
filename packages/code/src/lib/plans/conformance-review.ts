/**
 * Runs one conformance review a plan has asked for. One review is one
 * read-only supervisor-style turn (the assistant's harness plumbing, a plan
 * toolbox that declines every change) on the diff of the task's pull request.
 * The verdict is stored as a `conformance_verdict` plan event; one that finds
 * gaps raises a `conformance_gaps` trigger, which the supervisor handles like
 * any other judgment call (so the per-task turn cap applies to it).
 */

import type { PlanTrigger } from "../state/plan-supervision";
import type { PlanStore, PlanTask } from "../state/plans";
import { workspaceDbPath } from "../workspace/paths";
import { readTaskImplementationReport } from "../workspace/task-result";
import {
  buildConformancePrompt,
  CONFORMANCE_GAPS_TRIGGER,
  CONFORMANCE_VERDICT_EVENT,
  describeGaps,
  MAX_INLINE_REPORT_CHARS,
  parseConformanceVerdict,
} from "./conformance";
import type { ConformanceVerdict, RecheckBriefing } from "./conformance";
import { briefRecheck, isStaleRecheck } from "./conformance-recheck";
import { CONFORMANCE_ACTOR, runReviewTurn, writeTurnFile } from "./review-turn";
import type { ReviewEnd, ReviewRun, ReviewStores } from "./review-turn";
import { readTaskRunFacts } from "./supervisor-facts";
import { supervisorTurnDir } from "./supervisor-turn";

/** One review's prompt, and the files it points to (remove them after the turn). */
function stageReview(
  run: ReviewRun,
  task: PlanTask,
  work: {
    prUrl: string;
    diff: string;
    report: string | undefined;
    recheck: RecheckBriefing | undefined;
  },
): { prompt: string; files: string[] } {
  const { plan } = run;
  const { prUrl, diff, report, recheck } = work;
  const turnDir = supervisorTurnDir(run.workspaceDir, plan.id);
  const diffFile = writeTurnFile(turnDir, "pr.diff", diff);
  const reportFile =
    report && report.length > MAX_INLINE_REPORT_CHARS
      ? writeTurnFile(turnDir, "report.md", report)
      : undefined;
  const prompt = buildConformancePrompt({
    plan: { id: plan.id, title: plan.title, goal: plan.goal, contract: plan.contract },
    task: { localId: task.localId, title: task.title, brief: task.brief },
    prUrl,
    ...(report ? { report } : {}),
    ...(reportFile ? { reportFile } : {}),
    diff,
    diffFile,
    ...(recheck ? { recheck } : {}),
  });
  return { prompt, files: reportFile ? [diffFile, reportFile] : [diffFile] };
}

/** Store a verdict on the plan; one with gaps asks for a supervisor turn. */
function recordVerdict(
  run: ReviewRun,
  plans: PlanStore,
  trigger: PlanTrigger,
  review: {
    localId: string;
    prUrl: string;
    verdict: ConformanceVerdict;
    /** Why it was a re-review. */
    reason: string | undefined;
  },
): void {
  const { localId, prUrl, verdict, reason } = review;
  const planId = run.plan.id;
  plans.appendEvent(
    planId,
    CONFORMANCE_VERDICT_EVENT,
    CONFORMANCE_ACTOR,
    {
      taskKey: trigger.taskKey,
      localId,
      prUrl,
      verdict: verdict.verdict,
      items: verdict.items,
      ...(reason ? { reason } : {}),
    },
    run.now(),
  );
  if (verdict.verdict === "conforms") return;
  plans.supervision().addTrigger(
    {
      planId,
      kind: CONFORMANCE_GAPS_TRIGGER,
      ...(trigger.taskKey ? { taskKey: trigger.taskKey } : {}),
      detail: describeGaps(localId, prUrl, verdict),
    },
    run.now(),
  );
}

/** Review the finished task a trigger names. */
export async function reviewConformance(
  run: ReviewRun,
  { plans, queue }: ReviewStores,
  trigger: PlanTrigger,
): Promise<ReviewEnd> {
  const { plan } = run;
  const task = plans.tasks(plan.id).find((entry) => entry.taskKey === trigger.taskKey);
  if (!task) return "done";
  const dbPath = workspaceDbPath(run.workspaceDir);
  const base = { taskKey: trigger.taskKey, localId: task.localId };
  const recheck = briefRecheck({ plans, queue, dbPath }, plan.id, task, trigger.recheck);
  const prefix = recheck ? `re-review (${recheck.reason}): ` : "";
  const note = (kind: string, reason: string, extra: Record<string, unknown> = {}) =>
    plans.appendEvent(
      plan.id,
      kind,
      CONFORMANCE_ACTOR,
      { ...base, ...extra, reason: `${prefix}${reason}` },
      run.now(),
    );
  const row = task.taskKey ? queue.getByTaskKey(task.taskKey) : null;
  const facts = row ? readTaskRunFacts(dbPath, row) : undefined;
  const prUrl = facts?.prUrl;
  if (!row || !prUrl) {
    note("conformance_skipped", "the task has no pull request to review");
    return "done";
  }
  // A merge or close may have been recorded while the re-review waited.
  if (isStaleRecheck(recheck, dbPath, row)) {
    note("conformance_skipped", `${prUrl} is no longer open`, { prUrl });
    return "done";
  }
  let diff: string;
  try {
    diff = await run.fetchDiff({
      prUrl,
      repo: task.repo,
      ...(row.team ? { team: row.team } : {}),
    });
  } catch (error) {
    note(
      "conformance_skipped",
      `the diff of ${prUrl} could not be read: ${(error as Error).message}`,
    );
    return "done";
  }
  const { prompt, files } = stageReview(run, task, {
    prUrl,
    diff,
    report: readTaskImplementationReport(dbPath, row),
    recheck,
  });
  const turn = await runReviewTurn(run, prompt, files);
  if (turn.kind === "stop") return "stop";
  if (turn.kind === "failed") {
    note("conformance_failed", `the review turn failed: ${turn.error}`, { prUrl });
    return "done";
  }
  const parsed = parseConformanceVerdict(turn.text);
  if (!parsed.ok) {
    note("conformance_failed", `the reviewer's answer was not usable: ${parsed.error}`, { prUrl });
    return "done";
  }
  recordVerdict(run, plans, trigger, {
    localId: task.localId,
    prUrl,
    verdict: parsed.verdict,
    reason: recheck?.reason,
  });
  return "done";
}
