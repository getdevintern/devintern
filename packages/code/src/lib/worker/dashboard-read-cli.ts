/**
 * Read-only `devintern worker <runs|stats|automations|prs|queue|status|overview|logs|plans|suggestions|advise>`
 * commands: the dashboard's GET API without HTTP.
 *
 * Sandboxed agents cannot reach the worker dashboard on `localhost:4400` (a
 * bubblewrap network namespace has its own loopback), but they can read the
 * workspace state directory. These commands build the same
 * {@link DashboardData} the dashboard server uses and call its handlers
 * directly, so `--json` prints exactly the body of the matching `GET /api/...`
 * route and no query logic is duplicated.
 *
 * Strictly read-only: every store `DashboardData` opens for GET handlers uses
 * `bun:sqlite` `{ readonly: true }`, which reads committed rows still in the
 * WAL even when the state directory is mounted read-only (the native sandbox
 * does that). Nothing here creates, migrates, or writes the database, takes a
 * worker lock, opens a port, or touches the network.
 */

import { dirname, resolve } from "path";
import { parseArgs } from "util";
import { writeStderr, writeStdout } from "../cli/stdio";

import { loadWorkspaceAutomationActions } from "../automation/workspace-dashboard";
import {
  DashboardData,
  LOG_LEVELS,
  handleAgentPrs,
  handleAutomations,
  handleLogs,
  handleRunArtifact,
  handleRunArtifacts,
  handleRunDetail,
  handleRunHarnessLog,
  handleRunHarnessLogs,
  handleRuns,
  handleStats,
  handleWorkerStatus,
} from "../observability/dashboard-api";
import type { ApiResponse } from "../observability/dashboard-api";
import { resolveWorkspaceArgPath } from "../observability/dashboard-db";
import { handleOverview } from "../observability/dashboard-overview";
import {
  handleOpenSuggestions,
  handleRunSuggestions,
} from "../observability/dashboard-run-suggestions";
import { handleQueuedWork } from "../observability/queued-work";
import { errorDetails } from "../cli/error-codes";
import type { ErrorCode, StepContext } from "../cli/error-codes";
import { resolveWorkspaceDir, workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import { probeDatabase } from "./database-probe";
import {
  renderArtifact,
  renderArtifacts,
  renderAutomations,
  renderHarnessLog,
  renderHarnessLogs,
  renderRunSuggestions,
  renderLogs,
  renderMergedPrs,
  renderOpenSuggestions,
  renderOverview,
  renderPrs,
  renderQueue,
  renderRunDetail,
  renderRuns,
  renderStats,
  renderStatus,
} from "./dashboard-read-render";
import { ADVISE_SPEC, ADVISE_SUBCOMMAND_HELP } from "./dashboard-read-advisor";
import { PLANS_SHOW_SPEC, PLANS_SPEC } from "./dashboard-read-plans";
import { PLAN_ACTION_HELP_LINES } from "./plans-command";

/** Top-level `devintern worker` subcommands handled here. */
export const WORKER_READ_COMMANDS = [
  "runs",
  "stats",
  "automations",
  "prs",
  "queue",
  "status",
  "overview",
  "logs",
  "plans",
  "suggestions",
  "advise",
] as const;

export type WorkerReadCommand = (typeof WORKER_READ_COMMANDS)[number];

/** Whether `name` is one of the read-only dashboard subcommands. */
export function isWorkerReadCommand(name: string | undefined): name is WorkerReadCommand {
  return (WORKER_READ_COMMANDS as readonly string[]).includes(name ?? "");
}

/** Output sinks (tests capture them; the CLI writes to the process streams). */
export interface WorkerReadIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const PROCESS_IO: WorkerReadIo = {
  stdout: writeStdout,
  stderr: writeStderr,
};

type OptionSpec = { type: "string" | "boolean"; short?: string };
type ParsedValues = Record<string, string | boolean | undefined>;

export interface CommandSpec {
  /** Usage line after `devintern worker `. */
  usage: string;
  /** Route served by the dashboard (shown in help). */
  route: string;
  description: string;
  /** Command-specific options and their help lines. */
  options: Record<string, OptionSpec>;
  optionHelp: string[];
  positionals: { min: number; max: number };
  /** Flag → API query param, for rewriting handler 400 messages to flag names. */
  flagParams?: Record<string, string>;
  /** Handler call; returns the response and the human renderer for its body. */
  run: (
    data: DashboardData,
    values: ParsedValues,
    positionals: string[],
  ) => { response: ApiResponse; render: (body: never) => string };
}

const COMMON_OPTIONS: Record<string, OptionSpec> = {
  json: { type: "boolean" },
  workspace: { type: "string" },
  help: { type: "boolean", short: "h" },
};

const COMMON_OPTION_HELP = [
  "  --json              Print the dashboard API response body (same JSON as the route)",
  "  --workspace <path>  Use this workspace.toml or workspace directory (default:",
  "                      ~/.devintern, or DEVINTERN_WORKSPACE_DIR)",
  "  -h, --help          Display this help message",
];

/** Build URL query params from CLI flag values (unset flags are omitted). */
function queryParams(values: ParsedValues, mapping: Record<string, string>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [flag, param] of Object.entries(mapping)) {
    const value = values[flag];
    if (typeof value === "string") params.set(param, value);
  }
  return params;
}

const RUNS_FLAG_PARAMS = {
  automation: "automationId",
  origin: "origin",
  status: "status",
  "task-key": "taskKey",
  search: "search",
  limit: "limit",
  offset: "offset",
};

const STATS_FLAG_PARAMS = { window: "window", tz: "tz" };
const PRS_FLAG_PARAMS = { state: "state", limit: "limit" };
const LOGS_FLAG_PARAMS = { lines: "limit", level: "level" };

const RUNS_SPEC: CommandSpec = {
  usage:
    "runs [--automation <id>] [--origin <origin>] [--status <status>] [--task-key <key>] [--search <text>] [--limit N] [--offset N]",
  route: "GET /api/runs",
  description: "List recorded runs, newest first, with optional filters.",
  options: {
    automation: { type: "string" },
    origin: { type: "string" },
    status: { type: "string" },
    "task-key": { type: "string" },
    search: { type: "string" },
    limit: { type: "string" },
    offset: { type: "string" },
  },
  optionHelp: [
    "  --automation <id>   Only runs of this automation",
    "  --origin <origin>   task | error_monitor | pr_mention | ci_fix | conflict_resolution |",
    "                      auto_merge | scheduled | estimate | manual | local",
    "  --status <status>   in_progress | succeeded | failed | deferred | escalated | abandoned",
    "  --task-key <key>    Only runs of this task key",
    "  --search <text>     Only runs whose task or ticket key, title, repository, automation id,",
    "                      or branch contains the text, or whose PR number is 1222 or #1222",
    "  --limit N           Page size, 1..200 (default 50)",
    "  --offset N          Rows to skip (default 0)",
  ],
  positionals: { min: 0, max: 0 },
  flagParams: RUNS_FLAG_PARAMS,
  run: (data, values) => ({
    response: handleRuns(data, queryParams(values, RUNS_FLAG_PARAMS)),
    render: renderRuns,
  }),
};

const RUNS_SHOW_SPEC: CommandSpec = {
  usage: "runs show <id>",
  route: "GET /api/runs/:id",
  description:
    "Show one run: stages (with detail), agent time and tokens, retry eligibility, harness logs, artifacts.",
  options: {},
  optionHelp: [],
  positionals: { min: 1, max: 1 },
  run: (data, _values, [id]) => ({
    response: handleRunDetail(data, id ?? ""),
    render: renderRunDetail,
  }),
};

const RUNS_LOGS_SPEC: CommandSpec = {
  usage: "runs logs <id> [<name>]",
  route: "GET /api/runs/:id/harness-logs[/:name]",
  description:
    "List a run's harness (agent transcript) logs, or print the redacted tail of one log.",
  options: {},
  optionHelp: [],
  positionals: { min: 1, max: 2 },
  run: (data, _values, [id, name]) =>
    name === undefined
      ? { response: handleRunHarnessLogs(data, id ?? ""), render: renderHarnessLogs }
      : {
          // The HTTP route URL-decodes the name segment; encode so any name round-trips.
          response: handleRunHarnessLog(data, id ?? "", encodeURIComponent(name)),
          render: renderHarnessLog,
        },
};

const RUNS_ARTIFACTS_SPEC: CommandSpec = {
  usage: "runs artifacts <id> [<artifact-id>]",
  route: "GET /api/runs/:id/artifacts[/:artifactId]",
  description: "List a run's registered artifacts, or print one artifact's redacted content.",
  options: {},
  optionHelp: [],
  positionals: { min: 1, max: 2 },
  run: (data, _values, [id, artifactId]) =>
    artifactId === undefined
      ? { response: handleRunArtifacts(data, id ?? ""), render: renderArtifacts }
      : {
          response: handleRunArtifact(data, id ?? "", encodeURIComponent(artifactId)),
          render: renderArtifact,
        },
};

const RUNS_SUGGESTIONS_SPEC: CommandSpec = {
  usage: "runs suggestions <id>",
  route: "GET /api/runs/:id/suggestions",
  description:
    "List the follow-up suggestions an automation run reported, with what was done about each.",
  options: {},
  optionHelp: [],
  positionals: { min: 1, max: 1 },
  run: (data, _values, [id]) => ({
    response: handleRunSuggestions(data, id ?? ""),
    render: renderRunSuggestions,
  }),
};

const SPECS: Record<string, CommandSpec> = {
  runs: RUNS_SPEC,
  "runs show": RUNS_SHOW_SPEC,
  "runs logs": RUNS_LOGS_SPEC,
  "runs artifacts": RUNS_ARTIFACTS_SPEC,
  "runs suggestions": RUNS_SUGGESTIONS_SPEC,
  plans: PLANS_SPEC,
  "plans show": PLANS_SHOW_SPEC,
  stats: {
    usage: "stats [--window 7d|30d|90d|all] [--tz <zone>]",
    route: "GET /api/stats",
    description:
      "Aggregate run statistics over a time window, with PR outcomes by implementation model and agent time and tokens by step and model.",
    options: { window: { type: "string" }, tz: { type: "string" } },
    optionHelp: [
      "  --window <window>   7d | 30d | 90d | all (default 30d)",
      "  --tz <zone>         IANA timezone for hour-of-day activity (default: worker host zone)",
    ],
    positionals: { min: 0, max: 0 },
    flagParams: STATS_FLAG_PARAMS,
    run: (data, values) => ({
      response: handleStats(data, queryParams(values, STATS_FLAG_PARAMS)),
      render: renderStats,
    }),
  },
  automations: {
    usage: "automations",
    route: "GET /api/automations",
    description: "Configured automations with their schedule, next due time, and last run.",
    options: {},
    optionHelp: [],
    positionals: { min: 0, max: 0 },
    run: (data) => ({ response: handleAutomations(data), render: renderAutomations }),
  },
  prs: {
    usage: "prs [--state open|merged] [--limit N]",
    route: "GET /api/agent-prs",
    description: "Pull/merge requests created by the agent: open ones, or recently merged.",
    options: { state: { type: "string" }, limit: { type: "string" } },
    optionHelp: [
      "  --state <state>     open | merged (default open)",
      "  --limit N           Merged PRs to return, 1..500 (default 50)",
    ],
    positionals: { min: 0, max: 0 },
    flagParams: PRS_FLAG_PARAMS,
    run: (data, values) => ({
      response: handleAgentPrs(data, queryParams(values, PRS_FLAG_PARAMS)),
      render: values.state === "merged" ? renderMergedPrs : renderPrs,
    }),
  },
  queue: {
    usage: "queue",
    route: "GET /api/queue",
    description: "Work queued but not started: ad-hoc tasks, retries, webhooks, automations.",
    options: {},
    optionHelp: [],
    positionals: { min: 0, max: 0 },
    run: (data) => ({ response: handleQueuedWork(data), render: renderQueue }),
  },
  status: {
    usage: "status",
    route: "GET /api/worker",
    description: "Worker liveness, durable queue counts, agent PR counts, and poll cursors.",
    options: {},
    optionHelp: [],
    positionals: { min: 0, max: 0 },
    run: (data) => ({ response: handleWorkerStatus(data), render: renderStatus }),
  },
  overview: {
    usage: "overview",
    route: "GET /api/overview",
    description: "Capacity, harness chain health, and tracker poll freshness.",
    options: {},
    optionHelp: [],
    positionals: { min: 0, max: 0 },
    run: (data) => ({ response: handleOverview(data), render: renderOverview }),
  },
  suggestions: {
    usage: "suggestions",
    route: "GET /api/suggestions",
    description: "Open follow-up suggestions of all runs, newest run first (up to 50).",
    options: {},
    optionHelp: [],
    positionals: { min: 0, max: 0 },
    run: (data) => ({ response: handleOpenSuggestions(data), render: renderOpenSuggestions }),
  },
  advise: ADVISE_SPEC,
  logs: {
    usage: "logs [--lines N] [--level all|info|warn|error]",
    route: "GET /api/logs",
    description: "Most recent worker log entries from the worker's capture files.",
    options: { lines: { type: "string" }, level: { type: "string" } },
    optionHelp: [
      "  --lines N           Entries to return, 1..1000 (default 500)",
      "  --level <level>     all | info | warn | error (default all)",
    ],
    positionals: { min: 0, max: 0 },
    flagParams: LOGS_FLAG_PARAMS,
    run: (data, values) => ({
      response: handleLogs(data, queryParams(values, LOGS_FLAG_PARAMS)),
      render: (body: Parameters<typeof renderLogs>[0]) =>
        renderLogs(
          body,
          LOG_LEVELS.find((level) => level === values.level),
        ),
    }),
  },
};

/** Commands with subcommands (`runs show`, `plans show`, ...). */
const SUBCOMMANDS: Partial<Record<WorkerReadCommand, ReadonlySet<string>>> = {
  runs: new Set(["show", "logs", "artifacts", "suggestions"]),
  plans: new Set(["show"]),
};

/** Usage text for one command. */
function commandHelp(spec: CommandSpec): string {
  return [
    `Usage: devintern worker ${spec.usage} [--json] [--workspace <path>]`,
    "",
    spec.description,
    `Same data as the worker dashboard's ${spec.route}, read straight from the workspace`,
    "state database: no dashboard, running worker, or network needed. Read-only.",
    "",
    "Options:",
    ...spec.optionHelp,
    ...COMMON_OPTION_HELP,
    ...(spec === RUNS_SPEC
      ? [
          "",
          "Subcommands:",
          "  runs show <id>                    Run detail with stages and retry info",
          "  runs logs <id> [<name>]           Harness log list, or one log's tail",
          "  runs artifacts <id> [<artifact>]  Artifact list, or one artifact's content",
          "  runs suggestions <id>             Follow-up suggestions the run reported",
        ]
      : []),
    ...(spec === PLANS_SPEC
      ? [
          "",
          "Subcommands:",
          "  plans show <planId>  Tasks, dependencies, and open questions (read-only)",
          "",
          "Subcommands that change or wait on a plan (`plans <name> --help` for options):",
          ...PLAN_ACTION_HELP_LINES,
        ]
      : []),
    ...(spec === ADVISE_SPEC ? ADVISE_SUBCOMMAND_HELP : []),
    "",
  ].join("\n");
}

/** Help lines listing these commands, for `devintern worker --help`. */
export const WORKER_READ_HELP_LINES = [
  "  runs                List runs (`runs show|logs|artifacts <id>` for one run)",
  "  stats               Aggregate run statistics (--window 7d|30d|90d|all)",
  "  automations         Configured automations with next due time and last run",
  "  prs                 Open agent pull/merge requests",
  "  queue               Queued work not started yet",
  "  status              Worker liveness, queue counts, poll cursors",
  "  overview            Capacity, harness chain health, tracker freshness",
  "  logs                Recent worker log entries (--lines N, --level)",
  "  plans               Orchestrator plans (`plans show <id>` for one plan)",
  "  suggestions         Open follow-up suggestions of all runs",
  "  advise              Recurring problems in how the workspace runs, and what is worth trying",
  "                      (`advise dismiss|fixed|reopen <key>` changes the state of one)",
];

/**
 * Resolve the workspace directory from `--workspace` or the default
 * (`DEVINTERN_WORKSPACE_DIR`, then `~/.devintern`). Shared with `devintern mcp`.
 */
export function resolveSelectedWorkspace(
  flag: string | undefined,
): { ok: true; dir: string } | { ok: false; error: string } {
  if (flag === undefined) return { ok: true, dir: resolveWorkspaceDir() };
  const configPath = resolveWorkspaceArgPath(flag);
  if (!configPath) {
    return {
      ok: false,
      error:
        `No workspace.toml at ${resolve(flag)}.\n` +
        "   Pass an existing workspace.toml or the directory that contains it.",
    };
  }
  return { ok: true, dir: dirname(configPath) };
}

/**
 * Build the dashboard data source the worker's embedded dashboard would use:
 * history and queues both in `<workspace>/state/queue.db`, liveness and
 * transcripts from the workspace home, automations from `workspace.toml`.
 *
 * Live in-process state the worker alone holds (working-window snapshot,
 * automation occurrences in flight) is unavailable and reported empty.
 *
 * @param workspaceDir - Workspace home
 */
export function createWorkerDashboardData(workspaceDir: string): DashboardData {
  const dbPath = workspaceDbPath(workspaceDir);
  return new DashboardData({
    dbPath,
    queueDbPath: dbPath,
    workingDir: workspaceDir,
    workspaceDir,
    retryMode: "schedule",
    automationActions: loadWorkspaceAutomationActions(workspaceDir),
  });
}

/** Resolve the command spec and the remaining args (`runs show 5` → `runs show`, `[5]`). */
function selectSpec(command: WorkerReadCommand, args: string[]): { key: string; rest: string[] } {
  if (args[0] !== undefined && SUBCOMMANDS[command]?.has(args[0])) {
    return { key: `${command} ${args[0]}`, rest: args.slice(1) };
  }
  return { key: command, rest: args };
}

/** Where a read command's failure next steps point. */
function readStepContext(workspaceDir: string): StepContext {
  return { workspaceDir, configPath: workspaceConfigPath(workspaceDir) };
}

/** Print a read failure (stderr, plus one JSON error object with `--json`) and return 1. */
function failRead(
  io: WorkerReadIo,
  target: { key: string; json: boolean; workspaceDir: string },
  failure: { code: ErrorCode; message: string; hints?: string[] },
): number {
  io.stderr(`❌ ${failure.message}\n`);
  for (const hint of failure.hints ?? []) io.stderr(`${hint}\n`);
  if (target.json) {
    const details = errorDetails(failure.code, readStepContext(target.workspaceDir), {
      // Only `not_found` reads this, and only run and plan reads return it.
      missing: target.key.startsWith("plans") ? "plan" : "run",
      command: `worker ${target.key}`,
    });
    io.stdout(`${JSON.stringify({ error: failure.message, ...details })}\n`);
  }
  return 1;
}

/**
 * Run one read-only dashboard command.
 *
 * @param command - Top-level worker subcommand (`runs`, `stats`, ...)
 * @param args - Remaining arguments
 * @param io - Output sinks
 * @returns Process exit code (0 success, 1 error)
 */
export function runWorkerReadCommand(
  command: WorkerReadCommand,
  args: string[],
  io: WorkerReadIo = PROCESS_IO,
): number {
  const { key, rest } = selectSpec(command, args);
  const spec = SPECS[key];
  if (!spec || !isWorkerReadKey(key)) {
    io.stderr(`❌ Unknown command: devintern worker ${key}\n`);
    return 1;
  }
  const target = { key, json: rest.includes("--json"), workspaceDir: resolveWorkspaceDir() };
  let values: ParsedValues;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: rest,
      options: { ...COMMON_OPTIONS, ...spec.options },
      allowPositionals: true,
      strict: true,
    });
    values = parsed.values as ParsedValues;
    positionals = parsed.positionals;
  } catch (error) {
    return failRead(io, target, {
      code: "invalid_arguments",
      message: error instanceof Error ? error.message : String(error),
      hints: [`   Run \`devintern worker ${key} --help\` for usage.`],
    });
  }
  if (values.help) {
    io.stdout(commandHelp(spec));
    return 0;
  }
  if (positionals.length < spec.positionals.min || positionals.length > spec.positionals.max) {
    return failRead(io, target, {
      code: "invalid_arguments",
      message: `Usage: devintern worker ${spec.usage}`,
    });
  }

  const workspace = resolveSelectedWorkspace(values.workspace as string | undefined);
  if (!workspace.ok) {
    const [message = workspace.error, ...hints] = workspace.error.split("\n");
    return failRead(io, target, { code: "no_workspace", message, hints });
  }
  target.workspaceDir = workspace.dir;
  const outcome = readWorkerDocument(workspace.dir, key, values, positionals);
  if (!outcome.ok) {
    // `queue` is a common first command: an empty queue before the worker has
    // ever started is not an error worth a red cross. Keep the database path
    // and the --workspace hint so a wrong workspace does not look like a
    // worker that has not started. Only a missing database takes this path:
    // an unreadable one (EACCES/EPERM, a sandbox denial) is a real error.
    // `--json` stays an error too: scripts need to tell "no database" from an
    // empty queue.
    if (outcome.dbMissing && key === "queue" && !values.json) {
      io.stdout(
        `ℹ️  ${outcome.error}\n` +
          "   The worker has not started yet; check `devintern worker service status`.\n",
      );
      return 0;
    }
    if (outcome.code === "invalid_arguments") {
      return failRead(io, target, {
        code: outcome.code,
        message: flagNamedMessage(outcome.error, spec.flagParams),
        hints: [`   Run \`devintern worker ${key} --help\` for usage.`],
      });
    }
    return failRead(io, target, { code: outcome.code, message: outcome.error });
  }
  if (values.json) {
    io.stdout(`${JSON.stringify(outcome.document)}\n`);
  } else {
    io.stdout(`${(outcome.render as (body: unknown) => string)(outcome.body)}\n`);
  }
  return 0;
}

/**
 * Rewrite a handler 400 message that starts with an API param name
 * (`limit must be ...`) to name the CLI flag instead (`--lines must be ...`).
 * Messages whose leading word is not a mapped param are returned unchanged.
 *
 * @param message - The handler's error message
 * @param flagParams - The command's flag → param mapping
 */
export function flagNamedMessage(
  message: string,
  flagParams: Readonly<Record<string, string>> = {},
): string {
  const space = message.indexOf(" ");
  if (space <= 0) return message;
  const param = message.slice(0, space);
  const flag = Object.keys(flagParams).find((name) => flagParams[name] === param);
  return flag === undefined ? message : `--${flag}${message.slice(space)}`;
}

/** Read-only command keys: the top-level commands plus the `runs` and `plans` subcommands. */
export type WorkerReadKey =
  | WorkerReadCommand
  | "runs show"
  | "runs logs"
  | "runs artifacts"
  | "runs suggestions"
  | "plans show";

function isWorkerReadKey(key: string): key is WorkerReadKey {
  return Object.hasOwn(SPECS, key);
}

/** Flag values of one read command, keyed by long flag name (`task-key`, `limit`, ...). */
export type WorkerReadValues = ParsedValues;

/** Outcome of {@link readWorkerDocument}. */
export type WorkerReadOutcome =
  | {
      ok: true;
      /** The dashboard route's response body. */
      body: unknown;
      /** What `--json` prints: the body, enveloped for `status` and `overview`. */
      document: unknown;
      render: (body: never) => string;
    }
  | {
      ok: false;
      error: string;
      /** Stable code: `not_found`, `invalid_arguments`, `database_unavailable`, ... */
      code: ErrorCode;
      /** The workspace database does not exist yet (the worker never started). */
      dbMissing: boolean;
    };

/**
 * Run one read command against a workspace and return what `--json` prints.
 * The single code path behind `devintern worker <command> --json` and the
 * `devintern mcp` read tools, so both read the same document.
 *
 * @param workspaceDir - Workspace home
 * @param key - Command key (`runs`, `runs show`, `stats`, ...)
 * @param values - Flag values by long flag name
 * @param positionals - Positional arguments (run id, log name, ...)
 */
export function readWorkerDocument(
  workspaceDir: string,
  key: WorkerReadKey,
  values: WorkerReadValues = {},
  positionals: string[] = [],
): WorkerReadOutcome {
  const spec = SPECS[key];
  if (!spec) {
    return {
      ok: false,
      error: `unknown read command: ${key}`,
      code: "invalid_arguments",
      dbMissing: false,
    };
  }
  const dbProbe = probeDatabase(workspaceDbPath(workspaceDir));
  // `status` still answers before the first successful start: a worker that
  // failed its license check never created the database, and saying why it
  // is stopped matters more than empty queue counts. Plan reads answer too:
  // a workspace without a database simply has no plans.
  const answersWithoutDb = key === "status" || key === "plans" || key === "plans show";
  if (dbProbe.kind !== "ok" && !(dbProbe.kind === "missing" && answersWithoutDb)) {
    return {
      ok: false,
      error: dbProbe.message,
      code: "database_unavailable",
      dbMissing: dbProbe.kind === "missing",
    };
  }
  const data = createWorkerDashboardData(workspaceDir);
  try {
    const { response, render } = spec.run(data, values, positionals);
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        error: errorMessage(response),
        code: statusErrorCode(response.status),
        dbMissing: false,
      };
    }
    return {
      ok: true,
      body: response.body,
      document: versionedDocument(key, response.body),
      render,
    };
  } finally {
    data.close();
  }
}

/** `schema` of the `worker status --json` / `worker overview --json` documents. */
export const WORKER_READ_JSON_SCHEMAS: Readonly<Record<string, string>> = {
  status: "devintern.worker-status",
  overview: "devintern.worker-overview",
};

/**
 * `status` and `overview` print the API body with the same envelope as the
 * other setup documents: `schema`, `version`, and `result` (the worker's
 * liveness, `worker.status`). Other commands print the body unchanged.
 */
function versionedDocument(key: string, body: unknown): unknown {
  const schema = WORKER_READ_JSON_SCHEMAS[key];
  if (!schema || !body || typeof body !== "object" || Array.isArray(body)) return body;
  const worker = (body as { worker?: { status?: unknown } }).worker;
  const result = typeof worker?.status === "string" ? worker.status : "unknown";
  return { schema, version: 1, result, ...body };
}

/** Error code of a non-2xx handler response. */
function statusErrorCode(status: number): ErrorCode {
  if (status === 404) return "not_found";
  if (status === 400) return "invalid_arguments";
  return "unexpected_error";
}

function errorMessage(response: ApiResponse): string {
  const body = response.body as { error?: unknown } | null;
  return typeof body?.error === "string" ? body.error : `request failed (${response.status})`;
}
