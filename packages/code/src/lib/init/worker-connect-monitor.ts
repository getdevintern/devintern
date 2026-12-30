/** What the error-monitor targets of `devintern worker connect` (Sentry, Datadog) share. */

import { OTHER_LOGIN_METHODS } from "../account/worker-pilot";
import { Utils } from "../utils";
import type { WorkspaceConfig } from "../workspace/config";
import type { ParsedConnectArgs, WorkerConnectCommandDeps } from "./worker-connect";

export interface MonitorConnectContext {
  config: WorkspaceConfig;
  workspaceDir: string;
  parsed: ParsedConnectArgs;
  deps: WorkerConnectCommandDeps;
  /** ` --workspace <path>` for follow-up commands, empty for the default workspace. */
  workspaceSuffix: string;
}

/** Repository for a monitor: `--repo`, else the checkout in `cwd` when it matches one. */
export async function resolveMonitorRepo({
  config,
  parsed,
  deps,
}: MonitorConnectContext): Promise<string | undefined> {
  if (parsed.repo || config.repos.length <= 1) return parsed.repo;
  const remote = await Utils.executeGitCommand(["remote", "get-url", "origin"], {
    cwd: deps.cwd ?? process.cwd(),
  });
  return remote.success
    ? config.repos.find((repo) => repo.remote === remote.output.trim())?.name
    : undefined;
}

/** Print a failure, record its `--json` document, and return the exit code. */
export function failMonitorConnect(
  context: MonitorConnectContext,
  failure: { code: string; error: string; missing?: string[] },
): number {
  const { code, error, missing } = failure;
  console.error(`❌ ${error}`);
  context.deps.sink?.docs.push({
    target: context.parsed.target,
    result: "failure",
    code,
    error,
    ...(missing ? { missing } : {}),
  });
  return 1;
}

/** Say that the run needs a DevIntern sign-in, record its `--json` step, and return exit code 2. */
export function requireMonitorSignIn(
  context: MonitorConnectContext,
  failure: { error: string; message: string },
): number {
  console.error(`❌ ${failure.message}`);
  context.deps.sink?.docs.push({
    target: context.parsed.target,
    result: "action_required",
    code: "not_signed_in",
    error: failure.error,
    nextSteps: [
      {
        id: "sign-in",
        message: `Sign in first, then run connect again. Other methods: ${OTHER_LOGIN_METHODS}`,
        command: `devintern worker login${context.workspaceSuffix} github --no-wait --json`,
      },
    ],
  });
  return 2;
}
