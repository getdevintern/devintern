/**
 * Validation for `devintern worker add` before anything is written: the
 * workspace file, the target repo and credential team, the brief, and the
 * delegating run. Each refusal is a {@link CommandFailure} with a stable code
 * and next steps, so `--json` and the MCP `delegate_task` tool can report it.
 */

import { existsSync, readFileSync } from "fs";

import type { AgentSelection } from "../agent/selection";
import type { CommandFailure } from "../cli/command-failure";
import { byClosestMatch, commandWithFlag } from "../cli/error-codes";
import { parseSuggestionId } from "../agent/run-suggestions";
import { captureTaskThreadTarget } from "../notifications/task-thread-target";
import type { TaskThreadTarget } from "../notifications/task-thread-target";
import type { NextStep } from "../observability/readiness-json";
import { appendRunOutput, parseRunId, RUN_ID_ENV, RUN_OUTPUTS_ENV } from "../state/run-outputs";
import type { InjectedTask, InjectedTaskStore } from "../state/injected-tasks";
import type { AddOptions } from "./add-args";
import type { RepoConfig, WorkspaceConfig } from "./config";
import { loadWorkerWorkspaceConfig, resolveCredentialTeam } from "./config";
import { MAX_INJECTED_BODY_CHARS } from "./injected-enqueue";

/** Where a new task's lineage is recorded: its parent run and that run's outputs file. */
export interface TaskLineage {
  parentRunId?: number;
  /** Outputs file of {@link parentRunId}; set only when the env names that same run. */
  outputsFile?: string;
}

/** A validated new task, ready to enqueue. */
export interface AddTarget {
  repo: RepoConfig;
  body: string;
  credentialTeam?: string;
  lineage: TaskLineage;
  agent?: AgentSelection;
  /** Host thread to report the settled result back to, when captured. */
  threadTarget?: TaskThreadTarget;
}

type Resolution<T> = { ok: true; value: T } | { ok: false; failure: CommandFailure };

const ADD_COMMAND = "devintern worker add";

/**
 * Resolve the delegating run: `--parent-run` wins over `DEVINTERN_RUN_ID`. The
 * outputs file is used only when it belongs to the chosen parent, so an
 * explicit `--parent-run` never credits the surrounding run with the task.
 */
function resolveTaskLineage(add: AddOptions, env: NodeJS.ProcessEnv): TaskLineage {
  const envRunId = parseRunId(env[RUN_ID_ENV]);
  const suggestionRunId =
    add.suggestion === undefined ? undefined : parseSuggestionId(add.suggestion);
  const parentRunId = add.parentRunId ?? envRunId ?? suggestionRunId;
  const outputs = env[RUN_OUTPUTS_ENV]?.trim();
  return {
    ...(parentRunId !== undefined ? { parentRunId } : {}),
    ...(outputs && parentRunId !== undefined && parentRunId === envRunId
      ? { outputsFile: outputs }
      : {}),
  };
}

/** Append the new task to its parent run's outputs file; failures only warn. */
export function recordTaskOutput(
  task: InjectedTask,
  lineage: TaskLineage,
  status: (m: string) => void,
): void {
  if (!lineage.outputsFile) return;
  try {
    appendRunOutput(lineage.outputsFile, {
      kind: "injected_task",
      id: task.id,
      taskKey: task.taskKey,
      title: task.title,
      repo: task.repo,
    });
  } catch (cause) {
    status(`⚠️  Could not record the task in the run outputs: ${(cause as Error).message}`);
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * One retry step per repo, closest to the requested name first. None when the
 * call cannot be repeated as a command (`args` undefined): the hints still
 * list the valid names.
 */
export function repoSteps(
  args: readonly string[] | undefined,
  names: readonly string[],
  requested?: string,
  command: string = ADD_COMMAND,
): NextStep[] {
  if (!args) return [];
  const ordered = requested ? byClosestMatch(requested, names) : [...names];
  return ordered.map((name, index): NextStep => ({
    id: index === 0 ? "retry-repo" : `retry-repo-${name}`,
    message:
      index === 0 && requested
        ? `Retry with "${name}", the closest worker repo (valid: ${names.join(", ")}).`
        : `Retry for repo "${name}".`,
    command: commandWithFlag(command, args, "--repo", name),
  }));
}

/** Resolve the target repo, or explain how to fix an unknown/ambiguous name. */
function resolveTargetRepo(
  config: WorkspaceConfig,
  requested: string | undefined,
  args: readonly string[] | undefined,
): Resolution<RepoConfig> {
  const names = config.repos.map((repo) => repo.name);
  if (requested) {
    const repo = config.repos.find((candidate) => candidate.name === requested);
    if (repo) return { ok: true, value: repo };
    return {
      ok: false,
      failure: {
        code: "unknown_repo",
        message: `Unknown repo "${requested}".`,
        hints: [`   Valid repos: ${names.join(", ")}`],
        nextSteps: repoSteps(args, names, requested),
      },
    };
  }
  const [onlyRepo] = config.repos;
  if (config.repos.length === 1 && onlyRepo) return { ok: true, value: onlyRepo };
  return {
    ok: false,
    failure: {
      code: "invalid_arguments",
      message: "--repo is required because this workspace has multiple repos.",
      hints: [`   Valid repos: ${names.join(", ")}`],
      nextSteps: repoSteps(args, names),
    },
  };
}

/** Resolve whose credentials the task uses (`--team`, or the repo's fixed team). */
function resolveTeam(
  config: WorkspaceConfig,
  repo: string,
  add: AddOptions,
  args: readonly string[] | undefined,
): Resolution<string | undefined> {
  const result = resolveCredentialTeam(config, repo, add.team);
  if (result.ok) return { ok: true, value: result.team?.name };
  const ambiguous = result.reason === "ambiguous";
  const candidates = ambiguous
    ? config.teams.filter((team) => team.repo === repo).map((team) => team.name)
    : config.teams.map((team) => team.name);
  const ordered = add.team ? byClosestMatch(add.team, candidates) : candidates;
  return {
    ok: false,
    failure: {
      code: "unknown_team",
      message: `${capitalize(result.error)}.`,
      ...(ambiguous
        ? { hints: ["   Pick whose credentials the task uses with --team <name>."] }
        : {}),
      nextSteps: args
        ? ordered.map((name, index) => ({
            id: index === 0 ? "retry-team" : `retry-team-${name}`,
            message: `Use team "${name}"'s credentials.`,
            command: commandWithFlag(ADD_COMMAND, args, "--team", name),
          }))
        : [],
    },
  };
}

/** Read and validate the task body (inline, file, or stdin). */
function resolveInjectedBody(add: AddOptions, readStdin: () => string): Resolution<string> {
  let body = add.body ?? "";
  if (add.bodyFile !== undefined) {
    try {
      body = add.bodyFile === "-" ? readStdin() : readFileSync(add.bodyFile, "utf8");
    } catch (readError) {
      return {
        ok: false,
        failure: {
          code: "invalid_arguments",
          message: `Could not read --body-file ${add.bodyFile}: ${(readError as Error).message}`,
          nextSteps: [],
        },
      };
    }
  }
  if (body.length > MAX_INJECTED_BODY_CHARS) {
    return {
      ok: false,
      failure: {
        code: "body_too_large",
        message: `Body is too large (${body.length} chars; maximum ${MAX_INJECTED_BODY_CHARS}).`,
        hints: ["   Move long context into the repo or link it from the title."],
      },
    };
  }
  return { ok: true, value: body };
}

/**
 * Load the selected workspace for `worker add` (manual_only repos are not
 * targets: ad-hoc tasks run in the worker).
 */
export function loadAddWorkspace(configPath: string): Resolution<WorkspaceConfig> {
  if (!existsSync(configPath)) {
    return {
      ok: false,
      failure: {
        code: "no_workspace",
        message: `No workspace.toml at ${configPath}.`,
        hints: ["   Run `devintern worker scaffold` first, then `devintern worker add-repo`."],
      },
    };
  }
  let config: WorkspaceConfig;
  try {
    config = loadWorkerWorkspaceConfig(configPath);
  } catch (loadError) {
    return {
      ok: false,
      failure: {
        code: "workspace_invalid",
        message: `Could not read ${configPath}: ${(loadError as Error).message}`,
      },
    };
  }
  if (config.repos.length === 0) {
    return {
      ok: false,
      failure: {
        code: "workspace_invalid",
        message: `No repos configured for the worker in ${configPath} (manual_only repos are skipped).`,
        hints: ["   Run `devintern worker add-repo` inside a checkout first."],
      },
    };
  }
  return { ok: true, value: config };
}

/**
 * The arguments a retry command may repeat, or undefined when repeating them
 * would not reproduce the call: a brief read from stdin (`--body-file -`, the
 * MCP `delegate_task` path) is gone, so the command would hang or enqueue an
 * empty brief, and a pinned agent is not a CLI flag.
 */
function retryableArgs(
  add: AddOptions,
  args: readonly string[],
  agent: AgentSelection | undefined,
): readonly string[] | undefined {
  return add.bodyFile === "-" || agent ? undefined : args;
}

/**
 * Validate a new task's repo, team, and body. Validated before enqueue so a
 * typo or an ambiguous fixed-team setup fails here, not later in the worker.
 *
 * @param config - Worker workspace config
 * @param add - Parsed `worker add` options
 * @param args - The raw arguments, for the retry commands in next steps
 * @param context - stdin reader, environment, a pinned agent, and thread capture
 */
export function resolveAddTarget(
  config: WorkspaceConfig,
  add: AddOptions,
  args: readonly string[],
  context: {
    readStdin: () => string;
    env: NodeJS.ProcessEnv;
    agent?: AgentSelection;
    /** Explicit thread id (MCP `thread_id`), wins over the environment. */
    threadId?: string;
    /** MCP `notify_thread`; `false` opts out. */
    notifyThread?: boolean;
    /** CLI `--no-notify-thread`; `true` opts out. */
    noNotifyThread?: boolean;
    /** Receives the non-fatal warning for an invalid captured thread id. */
    warn?: (message: string) => void;
  },
): Resolution<AddTarget> {
  const retryArgs = retryableArgs(add, args, context.agent);
  const repo = resolveTargetRepo(config, add.repo, retryArgs);
  if (!repo.ok) return repo;
  const team = resolveTeam(config, repo.value.name, add, retryArgs);
  if (!team.ok) return team;
  const body = resolveInjectedBody(add, context.readStdin);
  if (!body.ok) return body;
  const thread = captureTaskThreadTarget(context.env, {
    threadId: context.threadId,
    notifyThread: context.notifyThread,
    noNotifyThread: context.noNotifyThread,
  });
  if (thread.warning) context.warn?.(thread.warning);
  return {
    ok: true,
    value: {
      repo: repo.value,
      body: body.value,
      lineage: resolveTaskLineage(add, context.env),
      ...(context.agent ? { agent: context.agent } : {}),
      ...(team.value ? { credentialTeam: team.value } : {}),
      ...(thread.target ? { threadTarget: thread.target } : {}),
    },
  };
}

/** `worker add --resume --no-notify-thread`: forget the row's captured thread. */
export function applyResumeThreadOptOut(
  store: Pick<InjectedTaskStore, "clearThreadTarget">,
  taskKey: string,
  noNotifyThread: boolean | undefined,
): void {
  if (noNotifyThread) store.clearThreadTarget(taskKey);
}
