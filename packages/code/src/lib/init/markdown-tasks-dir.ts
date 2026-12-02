/**
 * The markdown tracker's tasks folder (`MARKDOWN_TASKS_DIR`): setup creates
 * it when it does not exist yet, so accepting the suggested folder never
 * leaves the worker failing its query check on a missing directory.
 */
import { existsSync, mkdirSync, rmdirSync } from "fs";
import { dirname } from "path";

import { errorMessage } from "./worker-init-fs";

/** Outcome of {@link createMarkdownTasksDir}. */
export type CreateTasksDirResult =
  | { status: "exists" }
  /** `created`: the directories this call made, outermost first. */
  | { status: "created"; created: string[] }
  | { status: "failed"; error: string };

/**
 * Create `dir` and any missing parents (`mkdir -p`, the owner's default mode).
 *
 * @param dir - Absolute path of the tasks folder
 */
export function createMarkdownTasksDir(dir: string): CreateTasksDirResult {
  if (existsSync(dir)) return { status: "exists" };
  const missing: string[] = [];
  for (let current = dir; !existsSync(current); current = dirname(current)) {
    missing.unshift(current);
    if (dirname(current) === current) break;
  }
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { status: "failed", error: errorMessage(error) };
  }
  return { status: "created", created: missing };
}

/**
 * Remove directories {@link createMarkdownTasksDir} made, innermost first.
 * A directory that is no longer empty is kept (the user added files to it).
 *
 * @returns Directories that could not be removed, with the reason.
 */
export function removeCreatedTasksDirs(created: readonly string[]): string[] {
  const problems: string[] = [];
  for (const dir of [...created].reverse()) {
    try {
      rmdirSync(dir);
    } catch (error) {
      problems.push(`${dir}: ${errorMessage(error)}`);
      break;
    }
  }
  return problems;
}

/** The folder named by a markdown tracker's "tasks directory not found" error, if that is the error. */
export function missingTasksDirFromError(message: string): string | null {
  return /Markdown tasks directory not found: (.+)$/m.exec(message)?.[1]?.trim() ?? null;
}

/** Start of the report warning that names a folder setup created. */
export const CREATED_TASKS_DIR_WARNING = "Created the markdown tasks folder ";

/**
 * Non-interactive setup: create the saved markdown tasks folder when it is
 * missing, and say so in the report's warnings. Runs after the workspace files are
 * written; a run whose checks then fail removes what this created.
 *
 * @returns The directories created (empty when none were).
 */
export function ensurePlannedTasksDir(
  plan: { tracker: string; credentialEnv: Record<string, string | undefined> },
  warnings: string[],
): string[] {
  const dir = plan.credentialEnv.MARKDOWN_TASKS_DIR;
  if (plan.tracker !== "markdown" || !dir) return [];
  const result = createMarkdownTasksDir(dir);
  if (result.status === "exists") return [];
  if (result.status === "failed") {
    warnings.push(`Could not create the markdown tasks folder ${dir}: ${result.error}`);
    return [];
  }
  warnings.push(
    `${CREATED_TASKS_DIR_WARNING}${dir} (MARKDOWN_TASKS_DIR); add your task files there.`,
  );
  return result.created;
}
