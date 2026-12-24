import { ensureOutputBaseDir, resolveOutputBaseDir } from "@devintern/agent-harness";
import { dirname, join, resolve } from "path";

/**
 * Base directory for per-task output artifacts (task details, feasibility
 * assessments, summaries, attachments). Defaults to a private per-user
 * directory under the OS temp directory; overridable via DEVINTERN_OUTPUT_DIR.
 *
 * Everything under this directory is a write-only artifact; retry bookkeeping
 * lives in `~/.devintern/state/queue.db` (see lib/retry-state.ts).
 */
export function resolveOutputDir(): string {
  return resolveOutputBaseDir();
}

/**
 * Create the output base directory before artifacts are written. The default
 * (`<tmpdir>/devintern-tasks-<uid>`) must be a private directory owned by the
 * current user; an explicit `DEVINTERN_OUTPUT_DIR` is only created when missing.
 *
 * @throws {UnsafePrivateDirectoryError} When the default directory is a
 *   symlink or owned by another user.
 */
export function ensureOutputDir(): string {
  return ensureOutputBaseDir();
}

/**
 * Output directory for one task's artifacts.
 *
 * @param taskKey - Task key (lowercased for the directory name)
 * @throws {Error} When the key does not name a direct child of the output directory
 */
export function taskOutputDir(taskKey: string): string {
  const outputDir = resolveOutputDir();
  const taskDir = join(outputDir, taskKey.toLowerCase());
  if (dirname(resolve(taskDir)) !== resolve(outputDir)) {
    throw new Error(
      `Invalid task key "${taskKey}": its output directory would not be directly inside ${outputDir}`,
    );
  }
  return taskDir;
}
