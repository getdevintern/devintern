/**
 * `devintern worker plans <propose|enqueue|...>`: the orchestrator plan
 * operations as CLI subcommands. Input validation, result JSON and error codes
 * come from the definitions in `plans/plan-operations.ts`, which also generate
 * the MCP tools; this module only maps arguments onto their input fields and
 * prints. `plans` and `plans show` are read commands (`dashboard-read-plans.ts`).
 *
 * The CLI runs as the workspace operator: like `worker add`, `enqueue` is not
 * gated by `[mcp] allow_direct_delegation`.
 *
 * Exit status: 0 with a result (a `wait` that timed out included, as in the
 * tool), 1 on failure.
 */

import { existsSync, readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { parseArgs } from "util";
import { z } from "zod";

import { reportCommandFailure, stepContextFor } from "../cli/command-failure";
import type { CommandFailure, FailureSinks } from "../cli/command-failure";
import { workerCommand } from "../cli/error-codes";
import type { StepContext } from "../cli/error-codes";
import { writeStderr, writeStdout } from "../cli/stdio";
import { resolveWorkspaceArgPath } from "../observability/dashboard-db";
import { PlanOperationError, planStepSubject } from "../plans/plan-operation";
import type { PlanOperation } from "../plans/plan-operation";
import { OPERATOR_ACTOR, PLAN_OPERATIONS } from "../plans/plan-operations";
import { MAX_MCP_WAIT_SECONDS } from "../workspace/mcp-settings";

/** Output sinks and input source (tests inject them). */
export interface WorkerPlanActionOptions {
  log?: (message: string) => void;
  error?: (message: string) => void;
  /** Reads stdin for `--file -`. */
  readStdin?: () => string;
  /** How often `wait` re-reads the plan. */
  waitPollIntervalMs?: number;
}

/** How one subcommand's arguments become its operation's input. */
interface PlanAction {
  /** Name of the operation (and MCP tool) it runs. */
  operation: string;
  /** Usage after `devintern worker plans `. */
  usage: string;
  summary: string;
  /** Input fields taken from positional arguments, in order. */
  positionals: readonly string[];
  /** Long flag → input field. */
  flags: Readonly<Record<string, string>>;
  /** Input fields that are numbers. */
  numbers?: readonly string[];
  /** Input used for fields the arguments leave out. */
  defaults?: Readonly<Record<string, unknown>>;
  /** The whole input is a JSON object read from `--file`. */
  fromFile?: boolean;
  /** Human output of a result. */
  render: (document: never, steps: StepContext) => string[];
}

interface QuestionDoc {
  id: number;
  question: string;
  options: string[];
  status: string;
  taskKey?: string;
  answer?: string;
}

function questionLines(questions: readonly QuestionDoc[]): string[] {
  return questions.flatMap((question) => [
    `  #${question.id} [${question.status}]${question.taskKey ? ` ${question.taskKey}` : ""} ${question.question}`,
    ...question.options.map((option) => `      - ${option}`),
    ...(question.answer === undefined ? [] : [`      Answer: ${question.answer}`]),
  ]);
}

function answerHint(steps: StepContext, planId: string): string {
  return `Answer with: ${workerCommand(steps, `plans answer ${planId} <questionId> --answer <text>`)}`;
}

function renderProposed(
  document: { planId: string; warnings: string[] },
  steps: StepContext,
): string[] {
  return [
    `✅ Stored draft ${document.planId}; nothing runs yet.`,
    ...document.warnings.map((warning) => `⚠️  ${warning}`),
    `Enqueue it with: ${workerCommand(steps, `plans enqueue ${document.planId}`)}`,
  ];
}

function renderEnqueued(document: {
  planId: string;
  alreadyEnqueued: boolean;
  tasks: Array<{ localId: string; taskKey: string }>;
}): string[] {
  return [
    document.alreadyEnqueued
      ? `ℹ️  ${document.planId} was already enqueued.`
      : `✅ Enqueued ${document.planId}.`,
    ...document.tasks.map((task) => `  ${task.localId}  ${task.taskKey}`),
  ];
}

function renderPaused(document: { planId: string; paused: boolean; changed: boolean }): string[] {
  const state = document.paused ? "paused" : "running";
  return [
    document.changed
      ? `✅ ${document.planId}'s supervisor is now ${state}.`
      : `ℹ️  ${document.planId}'s supervisor was already ${state}.`,
  ];
}

function renderCancelled(document: {
  planId: string;
  cancelled: string[];
  running: string[];
}): string[] {
  return [
    `✅ Cancelled ${document.planId}; ${document.cancelled.length} pending task(s) withdrawn.`,
    ...(document.running.length > 0
      ? [`Still running (stop with \`worker cancel\`): ${document.running.join(", ")}`]
      : []),
  ];
}

function renderWaited(
  document: {
    planId: string;
    reason: string;
    status: string;
    timeoutSeconds: number;
    progress?: { done: number; total: number };
    questions: QuestionDoc[];
    report?: string;
  },
  steps: StepContext,
): string[] {
  const { planId, reason, progress } = document;
  const headline =
    reason === "timeout"
      ? `⏳ ${planId} is still ${document.status} after ${document.timeoutSeconds}s.`
      : reason === "question"
        ? `❓ ${planId} is waiting for an answer.`
        : `${planId} is ${document.status}.`;
  return [
    headline,
    ...(progress ? [`  Progress: ${progress.done}/${progress.total} done`] : []),
    ...questionLines(document.questions),
    ...(document.questions.length > 0 ? [answerHint(steps, planId)] : []),
    ...(document.report
      ? [`Final report: ${workerCommand(steps, `plans show ${planId} --json`)}`]
      : []),
  ];
}

function renderQuestions(
  document: { planId: string; questions: QuestionDoc[] },
  steps: StepContext,
): string[] {
  if (document.questions.length === 0) return ["No matching questions."];
  const open = document.questions.some((question) => question.status === "open");
  return [
    ...questionLines(document.questions),
    ...(open ? [answerHint(steps, document.planId)] : []),
  ];
}

function renderAnswered(document: { planId: string; questionId: number }): string[] {
  return [`✅ Answered question #${document.questionId} on ${document.planId}.`];
}

function renderInstructed(document: { planId: string }): string[] {
  return [`✅ Instruction recorded; ${document.planId}'s supervisor handles it in its next turn.`];
}

/** `pause`, `resume` and `enqueue` take only the plan id. */
const PLAN_ID_ONLY = { positionals: ["planId"], flags: {} } as const;

const PLAN_ACTIONS = {
  propose: {
    operation: "propose_plan",
    usage: "propose --file <plan.json|->",
    summary: "Store a plan as a draft",
    positionals: [],
    flags: {},
    fromFile: true,
    render: renderProposed,
  },
  enqueue: {
    ...PLAN_ID_ONLY,
    operation: "enqueue_plan",
    usage: "enqueue <planId>",
    summary: "Queue every task of a draft",
    render: renderEnqueued,
  },
  pause: {
    ...PLAN_ID_ONLY,
    operation: "pause_plan",
    usage: "pause <planId>",
    summary: "Pause the supervisor",
    render: renderPaused,
  },
  resume: {
    ...PLAN_ID_ONLY,
    operation: "resume_plan",
    usage: "resume <planId>",
    summary: "Resume the supervisor",
    render: renderPaused,
  },
  cancel: {
    operation: "cancel_plan",
    usage: "cancel <planId> [--reason <text>]",
    summary: "Cancel a plan and its pending tasks",
    positionals: ["planId"],
    flags: { reason: "reason" },
    render: renderCancelled,
  },
  wait: {
    operation: "wait_for_plan",
    usage: "wait <planId> [--timeout <seconds>] [--after-question-id <id>]",
    summary: "Wait for the end, a question, or the timeout",
    positionals: ["planId"],
    flags: { timeout: "timeoutSeconds", "after-question-id": "afterQuestionId" },
    numbers: ["timeoutSeconds", "afterQuestionId"],
    defaults: { timeoutSeconds: MAX_MCP_WAIT_SECONDS },
    render: renderWaited,
  },
  questions: {
    operation: "list_plan_questions",
    usage: "questions <planId> [--status open|answered|all]",
    summary: "List the supervisor's questions",
    positionals: ["planId"],
    flags: { status: "status" },
    render: renderQuestions,
  },
  answer: {
    operation: "answer_plan_question",
    usage: "answer <planId> <questionId> --answer <text>",
    summary: "Answer an open question",
    positionals: ["planId", "questionId"],
    flags: { answer: "answer" },
    numbers: ["questionId"],
    render: renderAnswered,
  },
  instruct: {
    operation: "instruct_plan_supervisor",
    usage: "instruct <planId> --message <text>",
    summary: "Give the supervisor an instruction",
    positionals: ["planId"],
    flags: { message: "message" },
    render: renderInstructed,
  },
} satisfies Record<string, PlanAction>;

/** A `worker plans` subcommand that runs a plan operation. */
export type PlanActionName = keyof typeof PLAN_ACTIONS;

/** Whether `name` is a `worker plans` subcommand handled here. */
export function isPlanAction(name: string | undefined): name is PlanActionName {
  return name !== undefined && Object.hasOwn(PLAN_ACTIONS, name);
}

/** The subcommand that runs each plan operation, by operation (MCP tool) name. */
export const PLAN_ACTION_BY_OPERATION: ReadonlyMap<string, string> = new Map(
  Object.entries(PLAN_ACTIONS).map(([name, action]) => [action.operation, name]),
);

/** Help lines listing these subcommands. */
export const PLAN_ACTION_HELP_LINES: readonly string[] = Object.values(PLAN_ACTIONS).flatMap(
  (action) => [`  plans ${action.usage}`, `                      ${action.summary}`],
);

function operationNamed(name: string): PlanOperation {
  const operation = PLAN_OPERATIONS.find((candidate) => candidate.name === name);
  if (!operation) throw new Error(`no plan operation named ${name}`);
  return operation;
}

function actionHelp(action: PlanAction, operation: PlanOperation): string {
  const described = (field: string) =>
    (operation.inputShape[field] as z.ZodType | undefined)?.description ?? field;
  const options = action.fromFile
    ? [
        "  --file <path|->     JSON object with the propose_plan input (title, goal, contract,",
        "                      tasks); - reads stdin",
      ]
    : Object.entries(action.flags).map(
        ([flag, field]) => `  --${flag.padEnd(17)} ${described(field)}`,
      );
  return [
    `Usage: devintern worker plans ${action.usage} [--json] [--workspace <path>]`,
    "",
    `${action.summary}. Same input, result and error codes as the ${operation.name} MCP tool.`,
    "",
    "Options:",
    ...options,
    "  --json              Print one JSON object on stdout, success or failure",
    "  --workspace <path>  Use this workspace.toml or workspace directory (default:",
    "                      ~/.devintern, or DEVINTERN_WORKSPACE_DIR)",
    "  -h, --help          Display this help message",
  ].join("\n");
}

type ParsedArguments =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      input: Record<string, unknown>;
      file?: string;
      workspace?: string;
    };

function parseActionArgs(action: PlanAction, args: string[]): ParsedArguments {
  const stringFlags = [...Object.keys(action.flags), ...(action.fromFile ? ["file"] : [])];
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        ...Object.fromEntries(stringFlags.map((flag) => [flag, { type: "string" as const }])),
        json: { type: "boolean" },
        workspace: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return { kind: "error", message: (error as Error).message };
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (values.help) return { kind: "help" };
  const file = typeof values.file === "string" ? values.file : undefined;
  if (parsed.positionals.length !== action.positionals.length || (action.fromFile && !file)) {
    return { kind: "error", message: `Usage: devintern worker plans ${action.usage}` };
  }
  const given: Array<[string, unknown]> = action.positionals.map((field, index) => [
    field,
    parsed.positionals[index],
  ]);
  for (const [flag, field] of Object.entries(action.flags)) {
    if (values[flag] !== undefined) given.push([field, values[flag]]);
  }
  const input: Record<string, unknown> = { ...action.defaults };
  for (const [field, value] of given) {
    // A value that is not a whole number stays a string, so the schema rejects it.
    const numeric = action.numbers?.includes(field) && /^\d+$/.test(String(value));
    input[field] = numeric ? Number(value) : value;
  }
  return {
    kind: "run",
    input,
    ...(file ? { file } : {}),
    ...(typeof values.workspace === "string" ? { workspace: values.workspace } : {}),
  };
}

/** The JSON object of `--file` (`-` is stdin). */
function readInputFile(
  file: string,
  readStdin: () => string,
): { ok: true; input: Record<string, unknown> } | { ok: false; message: string } {
  let text: string;
  try {
    text = file === "-" ? readStdin() : readFileSync(resolve(file), "utf8");
  } catch (error) {
    return { ok: false, message: `Could not read --file ${file}: ${(error as Error).message}` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, message: `--file ${file} is not valid JSON: ${(error as Error).message}` };
  }
  const object = z.record(z.string(), z.unknown()).safeParse(value);
  return object.success
    ? { ok: true, input: object.data }
    : { ok: false, message: `--file ${file} must hold one JSON object.` };
}

/** Schema problems, naming the flag or argument each field came from. */
function inputErrorMessage(action: PlanAction, error: z.ZodError): string {
  const label = (path: string) => {
    const flag = Object.keys(action.flags).find((name) => action.flags[name] === path);
    if (flag) return `--${flag}`;
    return action.positionals.includes(path) ? `<${path}>` : path || "input";
  };
  const problems = error.issues.map(
    (issue) => `- ${label(issue.path.join("."))}: ${issue.message}`,
  );
  return `Invalid input:\n${problems.join("\n")}`;
}

/** The workspace `--workspace` selects: a `workspace.toml` or its directory. */
function selectWorkspace(flag: string | undefined): StepContext {
  const configPath = flag === undefined ? undefined : resolveWorkspaceArgPath(flag);
  if (configPath) return { workspaceDir: dirname(configPath), configPath };
  // Nothing there: name the file that was expected, also when a directory was given.
  const expected =
    flag === undefined || flag.endsWith(".toml") ? flag : join(flag, "workspace.toml");
  return stepContextFor(expected);
}

/**
 * Run one `worker plans` action.
 *
 * @param name - Subcommand (`propose`, `enqueue`, ...)
 * @param args - Remaining arguments
 * @param options - Sinks and input source
 * @returns Process exit code
 */
export async function runWorkerPlanAction(
  name: PlanActionName,
  args: string[],
  options: WorkerPlanActionOptions = {},
): Promise<number> {
  const log = options.log ?? ((message: string) => writeStdout(`${message}\n`));
  const error = options.error ?? ((message: string) => writeStderr(`${message}\n`));
  const action: PlanAction = PLAN_ACTIONS[name];
  const operation = operationNamed(action.operation);
  const sinks: FailureSinks = { json: args.includes("--json"), log, error };
  const command = `worker plans ${name}`;

  const parsed = parseActionArgs(action, args);
  if (parsed.kind === "help") {
    log(actionHelp(action, operation));
    return 0;
  }
  const steps = selectWorkspace(parsed.kind === "run" ? parsed.workspace : undefined);
  /** The delegation commands' failure object, plus the MCP tools' `message`. */
  const fail = (failure: CommandFailure): number =>
    reportCommandFailure({ ...failure, fields: { message: failure.message } }, sinks, steps);
  const invalid = (message: string): number =>
    fail({
      code: "invalid_arguments",
      message,
      hints: [`   Run \`devintern ${command} --help\` for usage.`],
      subject: { command },
    });

  if (parsed.kind === "error") return invalid(parsed.message);
  if (!existsSync(steps.configPath)) {
    return fail({ code: "no_workspace", message: `No workspace.toml at ${steps.configPath}.` });
  }
  let raw = parsed.input;
  if (parsed.file) {
    const read = readInputFile(parsed.file, options.readStdin ?? (() => readFileSync(0, "utf8")));
    if (!read.ok) return invalid(read.message);
    raw = read.input;
  }
  const input = z.object(operation.inputShape).safeParse(raw);
  if (!input.success) return invalid(inputErrorMessage(action, input.error));

  try {
    const document = await operation.handler(input.data, {
      workspaceDir: steps.workspaceDir,
      env: process.env,
      answerActor: OPERATOR_ACTOR,
      enforcesDelegationPolicy: false,
      ...(options.waitPollIntervalMs !== undefined
        ? { waitPollIntervalMs: options.waitPollIntervalMs }
        : {}),
      startProgress: (totalSeconds) => {
        error(`⏳ Waiting up to ${totalSeconds}s (Ctrl-C to detach)...`);
        return () => {};
      },
    });
    if (sinks.json) log(JSON.stringify(document));
    else log(action.render(document as never, steps).join("\n"));
    return 0;
  } catch (thrown) {
    if (thrown instanceof PlanOperationError) {
      return fail({
        code: thrown.code,
        message: thrown.message,
        subject: { ...planStepSubject(input.data), command },
      });
    }
    return fail({ code: "unexpected_error", message: (thrown as Error).message });
  }
}
