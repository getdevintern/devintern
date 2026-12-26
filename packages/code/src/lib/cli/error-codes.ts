/**
 * Stable error codes for the delegation and queue commands (`worker add`,
 * `worker wait`, `worker task show|update`, `worker cancel`,
 * `worker harness clear-limit`, the read-only `worker runs|overview|queue|...` commands and
 * the `worker plans` actions) and the
 * `devintern mcp` tools that wrap them.
 *
 * A failure carries one {@link ErrorCode} and its {@link NextStep}s, so a
 * coding agent can branch on the code and run the step without parsing prose.
 * The CLI prints them as `errorCode`/`nextSteps` in its `--json` object; the
 * MCP tools return `{ errorCode, message, nextSteps }` as `structuredContent`.
 * Both build them here, so they never disagree.
 *
 * Every next-step `command` runs as written on the worker host: it names the
 * workspace when it is not the default, and nothing in it waits for a prompt.
 */

import { existsSync } from "fs";
import { homedir } from "os";

import { TRIAL_DELEGATION_REFUSAL } from "../automation/trial-env";
import { shellQuote, workspaceEnvPrefixFor, workspaceFlagFor } from "../account/worker-pilot";
import type { NextStep } from "../observability/readiness-json";
import { doctorCommand, serviceStep, signInStep } from "../observability/readiness-json";
import { launchdAgentPath, systemdUnitPath } from "../worker/service";

/** One registry entry: what the code means and the step that usually follows. */
interface ErrorCodeEntry {
  /** One-line meaning. */
  meaning: string;
  /** The typical next step, in words (the docs table prints it). */
  nextStep: string;
  /** Default next steps; a caller with more specific ones passes those instead. */
  steps?: (ctx: StepContext, subject: StepSubject) => NextStep[];
}

/**
 * Every error code these commands and tools can return. Setup codes
 * (`worker init`, `doctor`, `connect`, `service`) share the vocabulary where
 * it fits (`invalid_arguments`, `workspace_invalid`, `no_worker`, ...).
 */
export const ERROR_CODES = {
  invalid_arguments: {
    meaning: "A flag, argument, or tool input is missing or invalid.",
    nextStep: "Fix the input; `--help` lists the options.",
    steps: (ctx, subject) => [
      ...(subject.refusedBy ? planStateSteps(ctx, subject) : []),
      ...(subject.command ? [helpStep(subject.command)] : []),
    ],
  },
  no_workspace: {
    meaning: "No `workspace.toml` at the selected path.",
    nextStep: "Pass the right `--workspace`, or create one with `devintern worker scaffold`.",
    steps: (ctx) => [scaffoldStep(ctx)],
  },
  workspace_invalid: {
    meaning: "`workspace.toml` could not be read, or it lists no worker repos.",
    nextStep: "Run `devintern worker doctor --json` and fix what it reports.",
    steps: (ctx) => [doctorStep(ctx)],
  },
  database_unavailable: {
    meaning: "The workspace database is missing (the worker never started) or unreadable.",
    nextStep: "Start the worker, or check access to the workspace state directory.",
    steps: (ctx) => [startWorkerStep(ctx), doctorStep(ctx)],
  },
  write_failed: {
    meaning: "The workspace state could not be written (permissions or a sandbox).",
    nextStep: "Grant write access to the workspace, then retry.",
    steps: (ctx) => [doctorStep(ctx)],
  },
  not_entitled: {
    meaning: "No license, trial, or Worker Pilot covers automation for this workspace.",
    nextStep: "Sign in with `devintern worker login github --no-wait --json`.",
    steps: (ctx) => [signInStep(ctx.workspaceDir, ctx.home)],
  },
  unknown_repo: {
    meaning: "The repo is not one of the workspace's worker repos.",
    nextStep: "Retry with a listed repo name (the closest match is filled in).",
  },
  unknown_team: {
    meaning: "`--team` names no team, or several teams own the repo and none was chosen.",
    nextStep: "Retry with `--team <name>`.",
  },
  body_too_large: {
    meaning: "The task brief is longer than the limit.",
    nextStep: "Shorten the brief; move long context into the repo and link it.",
  },
  unknown_dependency: {
    meaning: "`--after` names no ad-hoc task in this workspace.",
    nextStep: "Check the key with `devintern worker queue --json`.",
    steps: (ctx) => [listTasksStep(ctx)],
  },
  dependency_cycle: {
    meaning: "The dependency would make the task (transitively) depend on itself.",
    nextStep: "Drop the `--after` that closes the cycle.",
    steps: (ctx) => [listTasksStep(ctx)],
  },
  dependency_rejected: {
    meaning:
      "This workspace cannot honor the dependency (automations-only mode, unobservable merges).",
    nextStep: "Enqueue without `--after`, or fix the workspace setting the message names.",
  },
  not_found: {
    meaning:
      "No ad-hoc task, run, log, artifact, suggestion, plan, plan question, or advisor finding, opportunity or result with that key or id.",
    nextStep:
      "List what exists with `devintern worker queue --json`, `devintern worker runs --json`, " +
      "or `devintern worker plans --json`; for a question, " +
      "`devintern worker plans questions <id> --status all --json`.",
    steps: (ctx, { missing, planId }) => {
      if (missing === "question" && planId) return [listPlanQuestionsStep(ctx, planId)];
      if (missing === "plan") return [listPlansStep(ctx)];
      if (missing === "finding") return [listFindingsStep(ctx)];
      return [missing === "run" ? listRunsStep(ctx) : listTasksStep(ctx)];
    },
  },
  not_pending: {
    meaning: "The task is no longer pending (running or settled), so it cannot be edited.",
    nextStep:
      "Cancel it with `devintern worker cancel`, or re-queue it with `devintern worker add --resume`.",
  },
  not_resumable: {
    meaning:
      "`--resume` cannot re-queue this task (cancelled before it ran, or its agent is still running).",
    nextStep: "Enqueue it again with `devintern worker add`, or wait for the old agent to exit.",
  },
  already_finished: {
    meaning: "The task already finished, so there is nothing to cancel.",
    nextStep: "Read its result with `devintern worker task show <key> --json`.",
    steps: (ctx, { taskKey }) => (taskKey ? [showTaskStep(ctx, taskKey)] : []),
  },
  conflict: {
    meaning:
      "The task or plan changed meanwhile, or its state does not allow the request (a question already answered, a paused plan).",
    nextStep:
      "Re-read it with `devintern worker task show <key> --json` or `devintern worker plans show <id> --json`, then retry.",
    steps: (ctx, subject) =>
      subject.taskKey ? [showTaskStep(ctx, subject.taskKey)] : planStateSteps(ctx, subject),
  },
  no_worker: {
    meaning: "No worker is running for this workspace.",
    nextStep: "Start it with `devintern worker service start` (or `worker service install`).",
    steps: (ctx) => [startWorkerStep(ctx)],
  },
  request_failed: {
    meaning: "The running worker could not apply the control request.",
    nextStep: "Check the worker with `devintern worker status --json` and retry.",
    steps: (ctx) => [workerStatusStep(ctx)],
  },
  task_failed: {
    meaning: "The awaited task ran and failed.",
    nextStep:
      "Read it with `devintern worker task show <key> --json`; resume with `worker add --resume`.",
    steps: (ctx, { taskKey }) =>
      taskKey ? [showTaskStep(ctx, taskKey), resumeTaskStep(ctx, taskKey)] : [],
  },
  task_cancelled: {
    meaning: "The awaited task was cancelled.",
    nextStep:
      "Resume it with `devintern worker add --resume <key>` when it ran, or enqueue it again.",
    steps: (ctx, { taskKey }) =>
      taskKey ? [showTaskStep(ctx, taskKey), resumeTaskStep(ctx, taskKey)] : [],
  },
  wait_timeout: {
    meaning: "The wait deadline passed before the task settled; the task keeps going.",
    nextStep: "Wait again with `devintern worker wait <key> --json`.",
    steps: (ctx, { taskKey }) => (taskKey ? [waitAgainStep(ctx, [taskKey])] : []),
  },
  harness_paused: {
    meaning:
      "Every agent harness is usage-limited, so the task cannot start before the reset time.",
    nextStep:
      "Wait until the reset, or clear a false limit with `devintern worker harness clear-limit`.",
  },
  unknown_harness: {
    meaning: "The harness name is not a registered agent harness.",
    nextStep: "Retry with a listed harness name.",
  },
  delegation_disabled: {
    meaning:
      "Direct delegation over MCP is off (`[mcp] allow_direct_delegation = false`), or an " +
      "automation trial tried to queue work.",
    nextStep: "Use the `propose_task` tool; a person applies the proposal.",
  },
  unexpected_error: {
    meaning: "Anything else; the message says what failed.",
    nextStep: "Run `devintern worker doctor --json`.",
    steps: (ctx) => [doctorStep(ctx)],
  },
} as const satisfies Record<string, ErrorCodeEntry>;

/** A stable error code from {@link ERROR_CODES}. */
export type ErrorCode = keyof typeof ERROR_CODES;

/** The machine-readable part of a failure, added to a command's `--json` object. */
export interface ErrorDetails {
  errorCode: ErrorCode;
  nextSteps: NextStep[];
}

/** Where the failing command ran: the workspace its next steps must name. */
export interface StepContext {
  /** Workspace home. */
  workspaceDir: string;
  /** The workspace's `workspace.toml`. */
  configPath: string;
  /** Home directory (tests); decides when `--workspace` can be left out. */
  home?: string;
  /** Whether a worker service definition is installed (tests); detected when unset. */
  serviceInstalled?: boolean;
}

/** `devintern worker <rest>` with `--workspace` when the workspace is not the default. */
export function workerCommand(ctx: StepContext, rest: string): string {
  return `devintern worker ${rest}${workspaceFlagFor(ctx.configPath, ctx.home ?? homedir())}`;
}

/** Whether a worker service definition is installed on this host. */
function serviceInstalled(ctx: StepContext): boolean {
  if (ctx.serviceInstalled !== undefined) return ctx.serviceInstalled;
  const home = ctx.home ?? homedir();
  if (process.platform === "linux") return existsSync(systemdUnitPath(home));
  if (process.platform === "darwin") return existsSync(launchdAgentPath(home));
  return false;
}

/** Start the worker: the installed service, or install it first. */
export function startWorkerStep(ctx: StepContext): NextStep {
  if (!serviceInstalled(ctx)) return serviceStep(ctx.workspaceDir, ctx.home);
  return {
    id: "start-worker",
    message:
      "Start the installed worker service. To run it in the foreground instead (blocks this " +
      "terminal): devintern worker",
    command: `${workspaceEnvPrefixFor(ctx.workspaceDir, ctx.home ?? homedir())}devintern worker service start`,
  };
}

/** List the ad-hoc tasks of the workspace. */
export function listTasksStep(ctx: StepContext): NextStep {
  return {
    id: "list-tasks",
    message: "List the workspace's ad-hoc tasks and their keys.",
    command: workerCommand(ctx, "queue --json"),
  };
}

/** Read one task's brief, runs, and result. */
export function showTaskStep(ctx: StepContext, taskKey: string): NextStep {
  return {
    id: "show-task",
    message: `Read ${taskKey}'s status, runs, and result.`,
    command: workerCommand(ctx, `task show ${shellQuote(taskKey)} --json`),
  };
}

/** Re-queue a settled task on its branch. */
export function resumeTaskStep(ctx: StepContext, taskKey: string): NextStep {
  return {
    id: "resume-task",
    message: `Re-queue ${taskKey} on the same branch (the prior attempt's work is kept). Add \`--message "<your reply>"\` to answer why it stopped.`,
    command: workerCommand(ctx, `add --resume ${shellQuote(taskKey)} --json`),
  };
}

/** Answer a task whose run was handed back to a person. */
export function replyTaskStep(ctx: StepContext, taskKey: string): NextStep {
  return {
    id: "reply-task",
    message:
      `Read why ${taskKey} stopped. To answer it, re-queue the task with your reply: ` +
      `\`${replyCommand(ctx, taskKey)}\`.`,
    command: workerCommand(ctx, `task show ${shellQuote(taskKey)} --json`),
  };
}

/** The re-queue command with a placeholder for the person's reply. */
function replyCommand(ctx: StepContext, taskKey: string): string {
  return workerCommand(ctx, `add --resume ${shellQuote(taskKey)} --message "<your reply>"`);
}

/** Cancel a running task (its branch is kept for a resume). */
export function cancelTaskStep(ctx: StepContext, taskKey: string): NextStep {
  return {
    id: "cancel-task",
    message: `Stop ${taskKey}; its branch is kept, so \`worker add --resume\` can continue it.`,
    command: workerCommand(ctx, `cancel ${shellQuote(taskKey)} --json`),
  };
}

/** Wait on tasks again. */
export function waitAgainStep(ctx: StepContext, taskKeys: readonly string[]): NextStep {
  return {
    id: "wait",
    message: "The tasks keep running; wait on them again.",
    command: workerCommand(ctx, `wait ${taskKeys.map(shellQuote).join(" ")} --json`),
  };
}

function listRunsStep(ctx: StepContext): NextStep {
  return {
    id: "list-runs",
    message: "List recorded runs and their ids.",
    command: workerCommand(ctx, "runs --json"),
  };
}

/** List the open run suggestions and their ids. */
export function listSuggestionsStep(ctx: StepContext): NextStep {
  return {
    id: "list-suggestions",
    message: "List the open run suggestions and their ids.",
    command: workerCommand(ctx, "suggestions --json"),
  };
}

function listFindingsStep(ctx: StepContext): NextStep {
  return {
    id: "list-findings",
    message: "List every advisor finding and opportunity with its key.",
    command: workerCommand(ctx, "advise --all --json"),
  };
}

function listPlansStep(ctx: StepContext): NextStep {
  return {
    id: "list-plans",
    message: "List orchestrator plans and their ids.",
    command: workerCommand(ctx, "plans --json"),
  };
}

function showPlanStep(ctx: StepContext, planId: string): NextStep {
  return {
    id: "show-plan",
    message: `Read ${planId}'s status, tasks, and open questions.`,
    command: workerCommand(ctx, `plans show ${shellQuote(planId)} --json`),
  };
}

function listPlanQuestionsStep(ctx: StepContext, planId: string): NextStep {
  return {
    id: "list-plan-questions",
    message: `List ${planId}'s questions and their ids (MCP: list_plan_questions with status all).`,
    command: workerCommand(ctx, `plans questions ${shellQuote(planId)} --status all --json`),
  };
}

function enqueuePlanStep(ctx: StepContext, planId: string): NextStep {
  return {
    id: "enqueue",
    message: `Once the person agreed to the plan, queue ${planId}'s tasks (MCP: enqueue_plan).`,
    command: workerCommand(ctx, `plans enqueue ${shellQuote(planId)} --json`),
  };
}

/** Read the plan whose state refused a request, and enqueue it when it is still a draft. */
function planStateSteps(ctx: StepContext, { planId, refusedBy }: StepSubject): NextStep[] {
  if (!planId) return [];
  return [
    showPlanStep(ctx, planId),
    ...(refusedBy === "draft_plan" ? [enqueuePlanStep(ctx, planId)] : []),
  ];
}

function helpStep(command: string): NextStep {
  return {
    id: "help",
    message: "Read the command's options.",
    command: `devintern ${command} --help`,
  };
}

function doctorStep(ctx: StepContext): NextStep {
  return {
    id: "doctor",
    message: "Check the workspace, credentials, and worker, and fix what the report names.",
    command: doctorCommand(ctx.workspaceDir, ctx.home),
  };
}

function workerStatusStep(ctx: StepContext): NextStep {
  return {
    id: "worker-status",
    message: "Check whether the worker is running and healthy.",
    command: workerCommand(ctx, "status --json"),
  };
}

/** What the default next steps of a code may refer to. */
export interface StepSubject {
  /** The task the failure is about. */
  taskKey?: string;
  /** The plan the failure is about. */
  planId?: string;
  /** What was not found (`not_found`). */
  missing?: "task" | "run" | "plan" | "question" | "finding";
  /** The plan's state, not the input, caused the refusal; `draft_plan` when it needs enqueueing. */
  refusedBy?: "plan_state" | "draft_plan";
  /** The command that failed, for `--help` (`worker add`, `worker wait`, ...). */
  command?: string;
}

function scaffoldStep(ctx: StepContext): NextStep {
  return {
    id: "scaffold",
    message:
      "No workspace.toml there. Pass the right --workspace, or create one here, then " +
      "register a checkout with `devintern worker add-repo` inside it.",
    command: `${workspaceEnvPrefixFor(ctx.workspaceDir, ctx.home ?? homedir())}devintern worker scaffold`,
  };
}

/**
 * The `errorCode` and `nextSteps` of a failure.
 *
 * @param code - Stable code
 * @param ctx - Workspace the steps name
 * @param options - What the default steps refer to, or explicit steps that replace them
 */
export function errorDetails(
  code: ErrorCode,
  ctx: StepContext,
  options: StepSubject & { nextSteps?: NextStep[] } = {},
): ErrorDetails {
  const entry: ErrorCodeEntry = ERROR_CODES[code];
  return { errorCode: code, nextSteps: options.nextSteps ?? entry.steps?.(ctx, options) ?? [] };
}

/** Edit distance, for the closest-match suggestion. */
function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0]!;
    previous[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = previous[j]!;
      previous[j] = Math.min(
        above + 1,
        previous[j - 1]! + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[b.length]!;
}

/**
 * Order candidates by closeness to `input` (case-insensitive edit distance,
 * a prefix or substring match first). Stable for ties.
 */
export function byClosestMatch(input: string, candidates: readonly string[]): string[] {
  const needle = input.toLowerCase();
  const score = (candidate: string) => {
    const lower = candidate.toLowerCase();
    if (lower.includes(needle) || needle.includes(lower)) return -1;
    return editDistance(needle, lower);
  };
  return candidates
    .map((candidate, index) => ({ candidate, index, score: score(candidate) }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.candidate);
}

/**
 * Replace (or append) a flag's value in an argument list and render it as a
 * shell command, so a next step is the caller's own command with one fix.
 *
 * @param prefix - Command words before the arguments (`devintern worker add`)
 * @param args - The caller's arguments
 * @param flag - Long flag (`--repo`)
 * @param value - New value
 */
export function commandWithFlag(
  prefix: string,
  args: readonly string[],
  flag: string,
  value: string,
): string {
  const out: string[] = [];
  let replaced = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === flag && index + 1 < args.length) {
      out.push(flag, value);
      index += 1;
      replaced = true;
    } else if (arg.startsWith(`${flag}=`)) {
      out.push(flag, value);
      replaced = true;
    } else {
      out.push(arg);
    }
  }
  if (!replaced) out.push(flag, value);
  return [prefix, ...out.map(shellQuote)].join(" ");
}

/**
 * Code of a rejected dependency or task edit, from the shared messages of
 * `injected-enqueue.ts` and `task-update.ts`.
 */
export function dependencyErrorCode(message: string): ErrorCode {
  if (message === TRIAL_DELEGATION_REFUSAL) return "delegation_disabled";
  if (message.startsWith("dependency cycle")) return "dependency_cycle";
  if (message.startsWith("unknown dependency")) return "unknown_dependency";
  if (message.startsWith("cannot depend on")) return "dependency_rejected";
  return "invalid_arguments";
}

/**
 * Next steps while every harness in the worker's chain is usage-limited: wait
 * past the reset, or clear a falsely recorded limit.
 *
 * @param ctx - Workspace the steps name
 * @param pause - The chain and the end of its earliest usage-limit window
 * @param taskKeys - Tasks to wait on again
 * @param now - Clock (tests)
 */
export function harnessPausedSteps(
  ctx: StepContext,
  pause: { chain: readonly string[]; untilMs: number },
  taskKeys: readonly string[],
  now = Date.now(),
): NextStep[] {
  const until = new Date(pause.untilMs).toISOString();
  // Past the reset, plus time for the task to run once it starts.
  const timeout = Math.max(60, Math.ceil((pause.untilMs - now) / 1_000)) + 3_600;
  const steps: NextStep[] = [];
  if (taskKeys.length > 0) {
    steps.push({
      id: "wait-for-reset",
      message:
        `Every agent harness (${pause.chain.join(", ")}) is usage-limited until ${until}; ` +
        "the worker starts the task after that. Wait past the reset.",
      command: workerCommand(
        ctx,
        `wait ${taskKeys.map(shellQuote).join(" ")} --timeout ${timeout} --json`,
      ),
    });
  }
  const [primary] = pause.chain;
  if (primary) {
    steps.push({
      id: "clear-limit",
      message:
        `Only if ${primary}'s limit (until ${until}) was recorded by mistake: clear it so the ` +
        "worker uses it now. A real limit is simply hit again.",
      command: workerCommand(ctx, `harness clear-limit ${shellQuote(primary)} --json`),
    });
  }
  return steps;
}
