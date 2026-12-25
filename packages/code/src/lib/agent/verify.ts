import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { isHarnessDeferralError } from "./provider-block";
import { dirname, isAbsolute, join, resolve } from "path";
import { ensureOutputDir, taskOutputDir } from "../config/output-dir";
import {
  filterByPriority,
  getPRDiff,
  parseReviewFeedback,
  runAgentPrompt,
} from "../review/auto-review-loop";
import { buildVerdictFollowUpPrompt, VERDICT_DELIVERY_NOTE } from "../review/verdict-delivery";
import type { ReviewFeedback, ReviewFeedbackItem, ReviewPriority } from "../../types/auto-review";
import type { StepAgentOptions } from "../../types/settings";
import { isShuttingDown } from "../cli/shutdown-state";
import { SCRATCH_DIR_NOTE } from "../prompts/scratch-dir";
import { untrustedContentBlock } from "../prompts/untrusted-content";
import { MAX_DETAIL_LENGTH, noteRunFailure, recordRunStage } from "../state/run-recorder";
import { failureFromError } from "../state/run-outcome";
import type { TaskStepResult } from "../task/step-runner";
import type { DeliveryState } from "./run-harness-finalize";
import { harnessRoundLabel } from "../observability/harness-logs";
import { nextAgentRound } from "./agent-rounds";
import { runJudgingPass } from "./step-agent";
import { readHeadSha, readTreeSha } from "../utils/git-head";
import { runContext } from "../cli/context";
import { planCheckSection, readPlanCheck } from "./verify-plan";
import {
  describeRemainingWork,
  OUT_OF_REPO_NOTE,
  partitionByRepoScope,
  readBaseBranchFile,
} from "./verify-scope";
import type { RemainingWorkItem } from "./verify-scope";

export interface VerifyConfig extends StepAgentOptions {
  /** Inline instructions or a prompt file relative to the working directory. */
  prompt?: string;
  onFail?: "loopback" | "halt" | "warn";
  maxIterations?: number;
  minSeverity?: ReviewPriority;
}

export interface VerifyDependencies {
  getDiff: typeof getPRDiff;
  runAgent: typeof runAgentPrompt;
  parseFeedback: typeof parseReviewFeedback;
  filterItems: typeof filterByPriority;
  /** Commit `HEAD` points at, i.e. the code this verification reviews. */
  readHeadSha: (cwd: string) => string | undefined;
  /** A file as of the base branch, to check out-of-repository evidence. */
  readBaseFile: typeof readBaseBranchFile;
}

const defaultDeps: VerifyDependencies = {
  getDiff: getPRDiff,
  runAgent: runAgentPrompt,
  parseFeedback: parseReviewFeedback,
  filterItems: filterByPriority,
  readHeadSha,
  readBaseFile: readBaseBranchFile,
};

const DEFAULT_INSTRUCTIONS = `Verify whether the implementation satisfies the task's functional requirements. Check completeness, correctness, acceptance criteria, and regressions. Then apply a blast-radius lens: trace the callers, callees, and sibling consumers of the changed code beyond the diff and name the one fact the change is safe because of. Back each finding with evidence on this ladder (weakest to strongest): asserted, pointed at a real file:line, shown can't-happen, ran a check. Mark each item with a confidence of high (ran it), medium (pointed or can't-happen), or low (asserted or unproven); findings without evidence are reported with low confidence rather than dropped. Return only JSON with this shape: {"summary":"...","items":[{"priority":"critical|high|medium|low|info","confidence":"high|medium|low","category":"bug|testing|documentation|code-quality|performance|security|style","file":"path","line":"42","issue":"...","evidence":"command run and result, file:line, or unproven","suggestion":"..."}],"approved":true}. Report each unmet requirement as a high or critical item. Set approved true only when every requirement is satisfied.`;

/**
 * Appended to every verify prompt, custom ones included. Without it the
 * verifier blocks on acceptance items about the pull request, which no repair
 * round can satisfy, and the task escalates without ever opening one.
 */
const PRE_DELIVERY_NOTE = `This verification runs before delivery: the pull request does not exist yet and is created after verification. Requirements that can only be met on or after delivery (opening the pull request, its title or description, attaching screenshots or files to it, pull request comments, labels, reviewers, merging, posting to the tracker) are out of scope, and leaving them unmet does not prevent approval. Do not report them as high or critical; at most report them as info, naming any artifacts the implementer prepared for them, such as screenshot paths. Still report the work behind such a requirement as unmet when you can check that it was never done, for example screenshots that were never produced. A file meant only for the pull request need not appear in the diff.`;

const PRIORITIES: readonly ReviewPriority[] = ["critical", "high", "medium", "low", "info"];

function instructionsFor(config: VerifyConfig, workingDir: string): string {
  if (!config.prompt) return DEFAULT_INSTRUCTIONS;
  const path = isAbsolute(config.prompt) ? config.prompt : resolve(workingDir, config.prompt);
  return existsSync(path) ? readFileSync(path, "utf8") : config.prompt;
}

function buildVerifyPrompt(
  config: VerifyConfig,
  taskContent: string,
  diff: string,
  cwd: string,
  planSection = "",
) {
  // `taskContent` is the already-formatted task prompt assembled by our own
  // formatter: its untrusted sections are framed at the leaf. Wrap only the raw
  // external diff here; re-framing the task would nest frames and neutralize the
  // authentic inner boundary markers.
  const framedDiff = untrustedContentBlock(`\`\`\`diff\n${diff}\n\`\`\``, "implementation diff");
  return `${instructionsFor(config, cwd)}\n\n${PRE_DELIVERY_NOTE}\n\n${SCRATCH_DIR_NOTE}\n\n${OUT_OF_REPO_NOTE}\n\n${VERDICT_DELIVERY_NOTE}\n\n## Task\n${taskContent.trimEnd()}${planSection && `\n\n${planSection}`}\n\n## Implementation diff\n${framedDiff}`;
}

/**
 * Build a focused repair prompt for the next implementation run.
 *
 * @param remaining - Requirements that belong outside this repository, so the
 *   agent neither attempts them nor reports itself blocked on them
 */
export function buildRepairPrompt(
  taskContent: string,
  feedback: ReviewFeedback,
  remaining: readonly RemainingWorkItem[] = [],
): string {
  const findings = feedback.items
    .map(
      (item, index) =>
        `${index + 1}. [${item.priority}] ${item.issue}${item.file ? ` in ${item.file}` : ""}${item.confidence ? `\n   Confidence: ${item.confidence}` : ""}${item.evidence ? `\n   Evidence: ${item.evidence}` : ""}\n   Fix: ${item.suggestion}`,
    )
    .join("\n");
  // `taskContent` is our own already-framed task prompt; only the raw findings
  // from the verifier are external and need framing.
  const elsewhere =
    remaining.length > 0
      ? `\n\nThese requirements cannot be met in this repository and are tracked as remaining work. Do not attempt them, and do not report the task as partial or blocked because of them:\n\n${untrustedContentBlock(remaining.map((item) => `- ${describeRemainingWork(item)}`).join("\n"), "remaining work")}`
      : "";
  return `Your implementation did not fully satisfy the task. Address these findings with focused changes:\n\n${untrustedContentBlock(findings, "verification findings")}\n\nOriginal task:\n${taskContent.trimEnd()}\n\nDo not commit or push; the task runner handles delivery. The pull request is created after verification, so requirements that can only be met on or after delivery (such as attaching screenshots to it) are not yours to complete: prepare any files they need, and do not report the task as partial or blocked because of them.${elsewhere}`;
}

/** Directory holding the task's verification artifacts. */
function taskArtifactDir(state: DeliveryState): string {
  const ctx = state.context;
  if (!ctx.taskKey) return dirname(ctx.taskFile);
  ensureOutputDir();
  return taskOutputDir(ctx.taskKey);
}

async function saveVerification(
  state: DeliveryState,
  prompt: string,
  feedback: ReviewFeedback,
): Promise<void> {
  try {
    const taskDir = taskArtifactDir(state);
    mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(taskDir, "verify-prompt.txt"), prompt);
    writeFileSync(join(taskDir, "verify-feedback.json"), JSON.stringify(feedback, null, 2));
    await state.artifacts.addFile({
      key: "verification",
      path: join(taskDir, "verify-feedback.json"),
      title: "Verification report",
      kind: "verification",
      mediaType: "application/json",
    });
    await state.artifacts.addFile({
      key: "verification-prompt",
      path: join(taskDir, "verify-prompt.txt"),
      title: "Verification prompt",
      kind: "debug",
      mediaType: "text/plain",
    });
  } catch (error) {
    console.warn(`⚠️  Failed to save verification artifacts: ${error}`);
  }
}

/** Longest summary the bounded verify detail keeps; the stage summary has it in full. */
const MAX_DETAIL_SUMMARY_LENGTH = 4_000;
/** Bounds on the remaining work in the detail; the run report lists it all. */
const MAX_DETAIL_REMAINING_WORK = 10;
const MAX_DETAIL_REQUIREMENT_LENGTH = 300;

/**
 * Build the `verify` stage detail so its serialized form stays under
 * {@link MAX_DETAIL_LENGTH}.
 *
 * `recordRunStage` truncates a longer detail mid-JSON, which no reader can
 * parse. Both `run-delivery-head.ts` and the dashboard then lose the reviewed
 * SHA, and the drift note disappears, on exactly the runs with the most
 * findings. Keep `commitSha` before `items` and include only the findings that
 * fit; `total` and `blocking` still report the full counts.
 */
function boundedVerifyDetail(
  feedback: ReviewFeedback,
  blocking: ReviewFeedbackItem[],
  commitSha: string | undefined,
  remaining: readonly RemainingWorkItem[],
) {
  const findings = blocking.length > 0 ? blocking : feedback.items;
  const summary =
    feedback.summary.length > MAX_DETAIL_SUMMARY_LENGTH
      ? `${feedback.summary.slice(0, MAX_DETAIL_SUMMARY_LENGTH)}…`
      : feedback.summary;
  const base = {
    approved: feedback.approved,
    summary,
    blocking: blocking.length,
    total: feedback.items.length,
    ...(remaining.length > 0
      ? {
          remainingWork: remaining
            .slice(0, MAX_DETAIL_REMAINING_WORK)
            .map((item) => describeRemainingWork(item).slice(0, MAX_DETAIL_REQUIREMENT_LENGTH)),
        }
      : {}),
    ...(commitSha ? { commitSha } : {}),
  };
  // Leave room for `,"items":[`, the closing `]}` and the dropped closing brace.
  let budget = MAX_DETAIL_LENGTH - JSON.stringify(base).length - 64;
  const items: ReviewFeedbackItem[] = [];
  for (const item of findings) {
    const size = JSON.stringify(item).length + 1;
    if (size > budget) break;
    items.push(item);
    budget -= size;
  }
  return { ...base, items };
}

/**
 * Persist the prompt and raw agent output when no verdict could be parsed.
 *
 * Without this, a failed verification leaves only the parser's one-line error
 * on the ticket and the raw answer exists only in the harness transcript, so
 * nobody can tell whether the agent found a real problem or wrote bad JSON.
 */
async function saveVerificationFailure(
  state: DeliveryState,
  prompt: string,
  output: string,
): Promise<void> {
  try {
    const taskDir = taskArtifactDir(state);
    mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(taskDir, "verify-prompt.txt"), prompt);
    writeFileSync(join(taskDir, "verify-output.txt"), output);
    await state.artifacts.addFile({
      key: "verification-prompt",
      path: join(taskDir, "verify-prompt.txt"),
      title: "Verification prompt",
      kind: "debug",
      mediaType: "text/plain",
    });
    await state.artifacts.addFile({
      key: "verification-output",
      path: join(taskDir, "verify-output.txt"),
      title: "Verification agent output",
      kind: "debug",
      mediaType: "text/plain",
    });
  } catch (error) {
    console.warn(`⚠️  Failed to save verification failure artifacts: ${error}`);
  }
}

/**
 * Human-readable verification outcome for a halt, warn, or repair reason.
 *
 * The tracker comment and the dashboard both render this string, so it carries
 * the verdict summary plus the blocking findings — "verification failed"
 * without the findings is not actionable.
 *
 * @param feedback - Parsed verdict.
 * @param blocking - Findings at or above the configured threshold.
 * @param limit - Maximum findings listed inline before eliding the rest.
 */
export function describeVerificationFailure(
  feedback: ReviewFeedback,
  blocking: ReviewFeedbackItem[],
  limit = 8,
): string {
  const listed = blocking.slice(0, limit).map((item) => {
    const where = item.file ? ` (${item.file}${item.line ? `:${item.line}` : ""})` : "";
    return `- [${item.priority}] ${item.category}: ${item.issue}${where}`;
  });
  const remaining = blocking.length - listed.length;
  const more = remaining > 0 ? [`- …and ${remaining} more`] : [];
  return [
    `Verification found ${blocking.length} blocking finding(s): ${feedback.summary}`,
    ...listed,
    ...more,
  ].join("\n");
}

/**
 * Resolve the verification dependencies from the delivery state.
 *
 * The state carries the functions the rest of the pipeline already uses
 * ({@link PipelineContext}), so reading them here keeps verify aligned with the
 * configured agent/diff seams instead of the module-level defaults captured
 * when `verify.ts` was first evaluated.
 */
export function verifyDependencies(state: DeliveryState): VerifyDependencies {
  return {
    getDiff: () => state.getDiff(),
    // The state's runner is bound to the run's harness and model, so a pass
    // with the step's own agent goes around it.
    runAgent: (prompt, workingDir, harness, executablePath, options) =>
      options?.settings
        ? runAgentPrompt(prompt, workingDir, harness, executablePath, options)
        : state.runAgentPrompt(prompt, options),
    parseFeedback: (output) => state.parseReviewFeedback(output, { enforceApproval: false }),
    filterItems: (items, minPriority) => state.filterByPriority(items, minPriority),
    readHeadSha,
    readBaseFile: readBaseBranchFile,
  };
}

/**
 * Carry this step's latest out-of-repository requirements into the run report,
 * PR body, and ticket comment. Each verify step replaces only its own list.
 */
function reportRemainingWork(
  state: DeliveryState,
  step: string,
  remaining: readonly RemainingWorkItem[],
): void {
  state.briefing.setRemainingWork(step, remaining);
  if (runContext.activeTaskContext) {
    runContext.activeTaskContext.hasRemainingWork = state.briefing.remainingWork().length > 0;
  }
  if (remaining.length === 0) return;
  console.log(`📌 Remaining work outside this repository (not blocking):`);
  for (const item of remaining) console.log(`   - ${describeRemainingWork(item)}`);
}

/** What the verify prompt adds in a run with an approved plan; nothing in any other run. */
function planCheckInput(state: DeliveryState): { declared: string[]; section: string } {
  if (!state.context.approvedPlan) return { declared: [], section: "" };
  const declared = state.briefing.declaredDeviations();
  return { declared, section: planCheckSection(declared) };
}

/**
 * Compare the verdict with the approved plan: remember what the PR body has to
 * list, and add undeclared gaps to the findings.
 *
 * @param commitSha - The commit that was `HEAD` when verification read the diff
 */
function applyPlanCheck(
  state: DeliveryState,
  feedback: ReviewFeedback,
  declared: readonly string[],
  commitSha: string | undefined,
): ReviewFeedback {
  const plan = state.context.approvedPlan?.plan;
  const check = plan ? readPlanCheck(feedback.plan, plan, declared) : undefined;
  if (!check) return feedback;
  const tree = commitSha ? readTreeSha(commitSha) : undefined;
  state.briefing.planCheck.set(check.undeclared, tree);
  if (check.findings.length === 0) return feedback;
  return { ...feedback, approved: false, items: [...feedback.items, ...check.findings] };
}

/**
 * The step's limits with their defaults.
 *
 * @throws When the configuration holds an unknown value
 */
function verifyLimits(config: VerifyConfig): {
  maxIterations: number;
  minSeverity: ReviewPriority;
} {
  const maxIterations = config.maxIterations ?? 3;
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1) {
    throw new Error("verify.maxIterations must be a positive integer");
  }
  const minSeverity = config.minSeverity ?? "high";
  if (!PRIORITIES.includes(minSeverity)) {
    throw new Error(`Unknown verify.minSeverity: ${minSeverity}`);
  }
  if (config.onFail && !["loopback", "halt", "warn"].includes(config.onFail)) {
    throw new Error(`Unknown verify.onFail: ${config.onFail}`);
  }
  return { maxIterations, minSeverity };
}

/** Verify the committed diff before auto-review and publishing. */
export async function verifyImplementation(
  state: DeliveryState,
  deps: VerifyDependencies = defaultDeps,
  config: VerifyConfig | undefined = state.context.verify,
  repairStep = "repair",
): Promise<TaskStepResult | void> {
  if (!config) return;
  if (!state.enableGit) {
    return { kind: "warn", reason: "verify skipped: git workflow disabled" };
  }
  if (!state.committed) return { kind: "halt", reason: "No committed implementation to verify" };
  const { maxIterations, minSeverity } = verifyLimits(config);
  const workingDir = process.cwd();
  // The verdict describes HEAD as it is now. Record it so the dashboard can
  // tell whether later commits (auto-review fixes) changed what was verified.
  const commitSha = deps.readHeadSha(workingDir);
  const startedAt = Date.now();
  let prompt = "";
  let output = "";
  let feedback: ReviewFeedback | undefined;
  const { declared, section: planSection } = planCheckInput(state);
  // A transient-failure retry below reuses this round's label.
  const label = harnessRoundLabel("verify", nextAgentRound(state, "verify"));

  const judge = (text: string, passLabel: string) =>
    runJudgingPass(deps.runAgent, {
      step: config,
      own: { harness: state.context.harness, path: state.context.executablePath },
      prompt: text,
      workingDir,
      options: { label: passLabel, verdict: true, usageStep: "verify" },
    });

  // Transient diff, agent, and JSON failures get one retry. Usage limits and
  // network blocks must propagate immediately to worker failover.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const diff = deps.getDiff(state.context.prTargetBranch, workingDir);
      prompt = buildVerifyPrompt(config, state.context.taskContent, diff, workingDir, planSection);
      output = await judge(prompt, label);
      // Parse the verdict without the auto-review approval rule: this step owns
      // the policy (`minSeverity`), and resolving a contradiction below keeps a
      // deterministic rejection out of the transient-failure retry below.
      try {
        feedback = deps.parseFeedback(output, { enforceApproval: false });
      } catch {
        // The review may be fine but its verdict missing or in prose. Ask only
        // for the JSON instead of re-running the whole review.
        output = await judge(buildVerdictFollowUpPrompt(output), `${label} verdict`);
        feedback = deps.parseFeedback(output, { enforceApproval: false });
      }
      break;
    } catch (error) {
      if (isHarnessDeferralError(error)) throw error;
      // A termination signal kills the agent child (exit 130/143). Retrying
      // would spawn another child into a process that is already exiting, and
      // reporting it would add an "incomplete implementation" comment on top of
      // the shutdown handler's interruption feedback. Stop here; the shutdown
      // path owns the report.
      if (isShuttingDown()) {
        recordRunStage("verify", {
          startedAt,
          status: "skipped",
          summary: "Interrupted by shutdown",
          detail: {
            error: (error as Error).message,
            interrupted: true,
            ...(commitSha ? { commitSha } : {}),
          },
        });
        return { kind: "halt", haltKind: "stop", reason: "Interrupted during verification" };
      }
      if (attempt === 1) {
        const message = `Verification failed twice: ${(error as Error).message}`;
        // A missing verdict must still be diagnosable: keep the prompt and the
        // raw answer, and record the stage so the dashboard shows verification
        // instead of an unexplained halted implementation.
        await saveVerificationFailure(state, prompt, output);
        // The verify machinery itself failed (the diff, the review agent, or
        // its verdict), not the implementation: DevIntern's problem.
        noteRunFailure(failureFromError(error, "verify"));
        recordRunStage("verify", {
          startedAt,
          status: "failed",
          summary: (error as Error).message,
          detail: {
            error: (error as Error).message,
            attempts: 2,
            ...(commitSha ? { commitSha } : {}),
          },
        });
        return { kind: "halt", reason: message };
      }
      console.warn(`⚠️  Verification execution failed; retrying: ${(error as Error).message}`);
    }
  }
  if (!feedback) return { kind: "halt", reason: "Verification returned no verdict" };
  feedback = applyPlanCheck(state, feedback, declared, commitSha);
  const { inRepo, remaining } = partitionByRepoScope(feedback.items, (path) =>
    deps.readBaseFile(state.context.prTargetBranch, path, workingDir),
  );
  const blocking = deps.filterItems(inRepo, minSeverity);
  // A verdict that approves the work while listing findings at or above the
  // blocking threshold is contradictory. Resolve it here instead of rejecting
  // it: the findings are real, so the step's `onFail` policy decides — `warn`
  // continues, `halt` stops, `loopback` repairs.
  if (feedback.approved && blocking.length > 0) {
    console.warn(
      `⚠️  Verification verdict approved the work while listing ${blocking.length} blocking finding(s); treating it as rejected`,
    );
    feedback = { ...feedback, approved: false };
  }
  await saveVerification(state, prompt, feedback);
  console.log(`\n🔎 Verification: ${feedback.summary}`);
  reportRemainingWork(state, repairStep, remaining);
  recordRunStage("verify", {
    startedAt,
    status: blocking.length === 0 ? "succeeded" : "failed",
    summary: feedback.summary,
    detail: boundedVerifyDetail(feedback, blocking, commitSha, remaining),
  });
  if (blocking.length === 0) return;

  const failure = describeVerificationFailure(feedback, blocking);
  if (config.onFail === "warn") {
    console.warn(`⚠️  Verification found ${blocking.length} blocking issue(s); continuing`);
    return { kind: "warn", reason: failure };
  }
  if (config.onFail === "halt") {
    return { kind: "halt", reason: failure };
  }
  state.pendingFeedback = { ...feedback, items: inRepo };
  return { kind: "repeat", from: repairStep, maxRepeats: maxIterations, reason: failure };
}
