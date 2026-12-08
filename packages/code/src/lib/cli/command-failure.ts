/**
 * Print a delegation/queue command failure: the human lines on stderr and,
 * under `--json`, exactly one `{ error, errorCode, nextSteps }` object on
 * stdout for commands that have no other failure document.
 */

import { dirname, resolve } from "path";

import type { NextStep } from "../observability/readiness-json";
import { resolveWorkspaceDir, workspaceConfigPath } from "../workspace/paths";
import { errorDetails } from "./error-codes";
import type { ErrorCode, ErrorDetails, StepContext, StepSubject } from "./error-codes";

/** A failure before (or instead of) the command's own result document. */
export interface CommandFailure {
  code: ErrorCode;
  /** The JSON `error`, printed after `❌` on stderr. */
  message: string;
  /** Further human lines on stderr (hints), printed as given. */
  hints?: readonly string[];
  /** What the default next steps refer to. */
  subject?: StepSubject;
  /** Explicit next steps, replacing the code's defaults. */
  nextSteps?: NextStep[];
  /** Further fields of the JSON object. */
  fields?: Record<string, unknown>;
  /** Process exit code (default 1). */
  exitCode?: number;
}

/** Output sinks of a command. */
export interface FailureSinks {
  json: boolean;
  /** stdout */
  log: (message: string) => void;
  /** stderr */
  error: (message: string) => void;
}

/** The `errorCode`/`nextSteps` of a {@link CommandFailure}. */
export function failureDetails(failure: CommandFailure, ctx: StepContext): ErrorDetails {
  return errorDetails(failure.code, ctx, {
    ...failure.subject,
    ...(failure.nextSteps ? { nextSteps: failure.nextSteps } : {}),
  });
}

/**
 * Report a failure and return its exit code.
 *
 * @param failure - What failed
 * @param sinks - stdout/stderr and the `--json` flag
 * @param ctx - Workspace the next steps name
 */
export function reportCommandFailure(
  failure: CommandFailure,
  sinks: FailureSinks,
  ctx: StepContext,
): number {
  sinks.error(`❌ ${failure.message}`);
  for (const hint of failure.hints ?? []) sinks.error(hint);
  if (sinks.json) {
    sinks.log(
      JSON.stringify({
        error: failure.message,
        ...failure.fields,
        ...failureDetails(failure, ctx),
      }),
    );
  }
  return failure.exitCode ?? 1;
}

/**
 * The workspace a command uses: `--workspace <workspace.toml>`, else the
 * default home.
 */
export function stepContextFor(workspacePath: string | undefined): StepContext {
  const workspaceDir = workspacePath ? dirname(resolve(workspacePath)) : resolveWorkspaceDir();
  const configPath = workspacePath ? resolve(workspacePath) : workspaceConfigPath(workspaceDir);
  return { workspaceDir, configPath };
}

/** `--workspace` from raw arguments, for failures before they parse. */
export function rawWorkspaceFlag(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--workspace") return args[index + 1];
    if (arg.startsWith("--workspace=")) return arg.slice("--workspace=".length);
  }
  return undefined;
}
