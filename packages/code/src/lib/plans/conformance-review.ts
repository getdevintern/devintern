/**
 * Runs the conformance reviews a plan has asked for. One review is one
 * read-only supervisor-style turn (the assistant's harness plumbing, a plan
 * toolbox that declines every change) on the diff of the task's pull request.
 * The verdict is stored as a `conformance_verdict` plan event; one that finds
 * gaps raises a `conformance_gaps` trigger, which the supervisor handles like
 * any other judgment call (so the per-task turn cap applies to it).
 */

import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

import type { AgentHarness, UsageLimitError } from "@devintern/agent-harness";

import type { AssistantWorkspaceView } from "../assistant/selection";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { PlanTrigger } from "../state/plan-supervision";
import { PlanStore } from "../state/plans";
import type { Plan, PlanTask } from "../state/plans";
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
import type { ConformanceVerdict, DiffFetcher, RecheckBriefing } from "./conformance";
import { briefRecheck, isStaleRecheck } from "./conformance-recheck";
import { readTaskRunFacts } from "./supervisor-facts";
import { SupervisorToolbox } from "./supervisor-toolbox";
import { inheritedAssistantFields, runSupervisorTurn, supervisorTurnDir } from "./supervisor-turn";
import type { SupervisorBridgeStarter, SupervisorTurnLauncher } from "./supervisor-turn";

/** Actor recorded on conformance events. */
export const CONFORMANCE_ACTOR = "conformance";

/** Everything a batch of reviews needs. */
export interface ConformanceRun {
  workspaceDir: string;
  plan: Plan;
  triggers: readonly PlanTrigger[];
  harness: AgentHarness;
  /** The review follows the supervisor's own harness setting (not the assistant's model/effort). */
  ownHarness: boolean;
  assistant: AssistantWorkspaceView;
  fetchDiff: DiffFetcher;
  launcher?: SupervisorTurnLauncher;
  startBridge?: SupervisorBridgeStarter;
  signal: AbortSignal;
  now: () => number;
  /** The harness hit its usage limit: record it; the unfinished reviews stay pending. */
  onUsageLimit: (error: UsageLimitError) => void;
  log: (message: string) => void;
}

/** One finished review, as far as the batch is concerned. */
type ReviewEnd = "done" | "stop";

/**
 * Put a file (the diff, a long report) in the turn's directory. An earlier turn could write there, so
 * whatever sits at the path (a symlink, say) is removed, never written through.
 */
function writeTurnFile(turnDir: string, name: string, content: string): string {
  mkdirSync(turnDir, { recursive: true, mode: 0o700 });
  const path = join(turnDir, name);
  rmSync(path, { recursive: true, force: true });
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  return path;
}

/** One review's prompt, and the files it points to (remove them after the turn). */
function stageReview(
  run: ConformanceRun,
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
  run: ConformanceRun,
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

async function reviewOne(
  run: ConformanceRun,
  plans: PlanStore,
  queue: InjectedTaskStore,
  trigger: PlanTrigger,
  task: PlanTask,
): Promise<ReviewEnd> {
  const { plan } = run;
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
  const result = await runSupervisorTurn({
    workspaceDir: run.workspaceDir,
    planId: plan.id,
    harness: run.harness,
    prompt,
    toolbox: new SupervisorToolbox({
      workspaceDir: run.workspaceDir,
      planId: plan.id,
      readOnly: true,
    }),
    checkoutPaths: run.assistant.checkoutPaths,
    ...inheritedAssistantFields(run.assistant.settings, run.ownHarness),
    ...(run.launcher ? { launcher: run.launcher } : {}),
    ...(run.startBridge ? { startBridge: run.startBridge } : {}),
    signal: run.signal,
  });
  for (const file of files) rmSync(file, { force: true });
  if (!result.ok && "usageLimit" in result) {
    run.onUsageLimit(result.usageLimit);
    return "stop";
  }
  // The worker is stopping: the review did not finish and stays pending.
  if (run.signal.aborted) return "stop";
  if (!result.ok) {
    note("conformance_failed", `the review turn failed: ${result.error}`, { prUrl });
    return "done";
  }
  const parsed = parseConformanceVerdict(result.text);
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

/**
 * Review the tasks the triggers name, one after the other, and mark each
 * trigger handled once its verdict (or the reason there is none) is on the
 * plan. A usage limit or a worker shutdown stops the batch and leaves the
 * unfinished triggers pending.
 */
export async function runConformanceReviews(run: ConformanceRun): Promise<void> {
  const dbPath = workspaceDbPath(run.workspaceDir);
  const plans = new PlanStore(dbPath);
  const queue = new InjectedTaskStore(dbPath);
  try {
    const tasks = plans.tasks(run.plan.id);
    for (const trigger of run.triggers) {
      const task = tasks.find((entry) => entry.taskKey === trigger.taskKey);
      if (task && (await reviewSafely(run, plans, queue, trigger, task)) === "stop") {
        if (!run.signal.aborted) noteWaiting(run, plans);
        return;
      }
      plans.supervision().markTriggersHandled([trigger.id], run.now());
    }
  } finally {
    plans.close();
    queue.close();
  }
}

/** A review that throws is logged and counts as finished: it must not repeat forever. */
async function reviewSafely(
  run: ConformanceRun,
  plans: PlanStore,
  queue: InjectedTaskStore,
  trigger: PlanTrigger,
  task: PlanTask,
): Promise<ReviewEnd> {
  try {
    return await reviewOne(run, plans, queue, trigger, task);
  } catch (error) {
    run.log(
      `⚠️  [plans] ${run.plan.id}: reviewing ${task.localId} failed: ${(error as Error).message}`,
    );
    return "done";
  }
}

function noteWaiting(run: ConformanceRun, plans: PlanStore): void {
  plans.appendEvent(
    run.plan.id,
    "supervisor_waiting",
    "supervisor",
    {
      reason: "the harness hit its usage limit during a review; it will run again after the window",
    },
    run.now(),
  );
}
