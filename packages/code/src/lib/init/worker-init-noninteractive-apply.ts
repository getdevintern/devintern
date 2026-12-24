/**
 * The save step of flags-mode `worker init`: write `workspace.toml` and `.env`
 * atomically under the workspace lock, and put them back when the checks fail.
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";

import { upsertEnvVars } from "@devintern/utils";

import { redactUrlCredentials } from "../observability/dashboard-workspace";
import { parseWorkspaceConfig } from "../workspace/config";
import {
  CONFIG_TEMPLATE,
  ENV_TEMPLATE,
  appendRepoEntry,
  upsertWorkerOperatingPolicy,
  upsertWorkspaceDefaults,
} from "../workspace/init";
import {
  ensureWorkspaceCodeState,
  workspaceConfigPath,
  workspaceEnvPath,
} from "../workspace/paths";
import { acquireWorkspaceInitLock, errorMessage } from "./worker-init-fs";
import { writeFileAtomic } from "../utils/atomic-file";
import type { Plan, PlanFailure } from "./worker-init-noninteractive-plan";
import type { InitRepo, NonInteractiveInitReport } from "./worker-init-noninteractive-types";
import { RECOMMENDED_WORKER_POLICY } from "./worker-init-policy";

/** workspace.toml text after applying the plan to `current`, and the repo entry it implies. */
export function renderPlannedConfig(
  plan: Plan,
  current: string | null,
): { content: string; repo: InitRepo | null; seededProject?: string } {
  let content = upsertWorkspaceDefaults(current ?? CONFIG_TEMPLATE, {
    tracker: plan.setTracker ? plan.tracker : undefined,
    taskQuery: plan.setTaskQuery ? plan.taskQuery : undefined,
  });
  let repo: InitRepo | null = null;
  let seededProject: string | undefined;
  if (plan.repo) {
    const appended = appendRepoEntry(content, plan.repo.remote, {
      conflicts: plan.repo.conflicts,
      projectKey: plan.repo.projectKey,
      defaultBranch: plan.repo.defaultBranch,
    });
    content = appended.content;
    seededProject = appended.seededProject;
    repo = {
      name: appended.name,
      remote: redactUrlCredentials(plan.repo.remote),
      added: appended.added,
      ...(appended.added && plan.repo.defaultBranch
        ? { defaultBranch: plan.repo.defaultBranch }
        : {}),
      ...(plan.repo.branch ? { branch: plan.repo.branch } : {}),
    };
  }
  if (plan.writeRecommendedPolicy) {
    // Last, exactly where the wizard's settings step writes them.
    content = upsertWorkerOperatingPolicy(content, {
      ...RECOMMENDED_WORKER_POLICY,
      activeWindows: [],
    });
  }
  return { content, repo, seededProject };
}

/** True when applying the plan would change neither workspace.toml nor `.env`. */
export function planChangesNothing(plan: Plan, workspaceDir: string): boolean {
  if (plan.configSnapshot === null) return false;
  if (Object.keys(plan.envUpdates).length > 0) return false;
  if (!existsSync(workspaceEnvPath(workspaceDir))) return false;
  return renderPlannedConfig(plan, plan.configSnapshot).content === plan.configSnapshot;
}

/** What {@link applyPlan} replaced, so a failed run can put it back. */
export interface AppliedWrite {
  path: string;
  /** Content before this run, or null when the file did not exist. */
  previous: string | null;
  written: string;
}

/** Phase 2: write workspace.toml and `.env` under the workspace lock. */
export function applyPlan(
  plan: Plan,
  workspaceDir: string,
):
  | {
      ok: true;
      filesWritten: string[];
      writes: AppliedWrite[];
      repo: NonInteractiveInitReport["repo"];
      seededProject?: string;
    }
  | PlanFailure {
  try {
    mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return {
      ok: false,
      code: "write_failed",
      error: `Cannot create ${workspaceDir}: ${errorMessage(error)}`,
    };
  }
  const lock = acquireWorkspaceInitLock(workspaceDir);
  if (!lock.ok) return { ...lock, code: "workspace_busy" };
  try {
    const configPath = workspaceConfigPath(workspaceDir);
    const current = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
    if (current !== plan.configSnapshot) {
      return {
        ok: false,
        code: "workspace_busy",
        error: `The workspace is being modified: ${configPath} changed while this command ran. Re-run it.`,
      };
    }

    const { content, repo, seededProject } = renderPlannedConfig(plan, current);
    try {
      parseWorkspaceConfig(content, configPath);
    } catch (error) {
      return {
        ok: false,
        code: "workspace_invalid",
        error: `Refusing to write an invalid ${configPath}: ${errorMessage(error)}`,
      };
    }

    const writes: AppliedWrite[] = [];
    // Credentials first: a config that names a tracker without its
    // credentials is worse than credentials with no config change.
    const envPath = workspaceEnvPath(workspaceDir);
    const envExists = existsSync(envPath);
    if (!envExists || Object.keys(plan.envUpdates).length > 0) {
      const previous = envExists ? readFileSync(envPath, "utf8") : null;
      const written = upsertEnvVars(previous ?? ENV_TEMPLATE, plan.envUpdates);
      writeFileAtomic(envPath, written, 0o600);
      writes.push({ path: envPath, previous, written });
    }
    if (content !== current) {
      // A new config is owner-only; an existing one keeps its mode.
      writeFileAtomic(configPath, content, current === null ? 0o600 : undefined);
      writes.push({ path: configPath, previous: current, written: content });
    }
    ensureWorkspaceCodeState(workspaceDir);
    return {
      ok: true,
      filesWritten: writes.map((write) => write.path),
      writes,
      repo,
      seededProject,
    };
  } catch (error) {
    return {
      ok: false,
      code: "write_failed",
      error: `Cannot write to ${workspaceDir}: ${errorMessage(error)}`,
    };
  } finally {
    lock.release();
  }
}

/**
 * Put back what {@link applyPlan} wrote, under the workspace lock. A file that
 * changed again since (another process) is left alone and reported.
 *
 * @returns Files that could not be restored, with the reason.
 */
export function rollbackWrites(workspaceDir: string, writes: AppliedWrite[]): string[] {
  if (writes.length === 0) return [];
  const lock = acquireWorkspaceInitLock(workspaceDir);
  if (!lock.ok) return writes.map((write) => `${write.path}: ${lock.error}`);
  const problems: string[] = [];
  try {
    for (const write of [...writes].reverse()) {
      try {
        const now = existsSync(write.path) ? readFileSync(write.path, "utf8") : null;
        if (now !== write.written) {
          problems.push(`${write.path}: changed by another process; left as it is`);
          continue;
        }
        if (write.previous === null) rmSync(write.path, { force: true });
        else writeFileAtomic(write.path, write.previous);
      } catch (error) {
        problems.push(`${write.path}: ${errorMessage(error)}`);
      }
    }
  } finally {
    lock.release();
  }
  return problems;
}
