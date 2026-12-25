/**
 * Private temp directory of one agent run.
 *
 * Agents clean up with `rm -rf`. When every run shares the OS temp directory,
 * a wrong path or glob there deletes the scratch files of another task. Each
 * run therefore gets its own directory as `TMPDIR`, the sandbox grants that
 * one instead of the shared parent, and it is removed when the run ends.
 */

import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * Name prefix of the per-run directories. Short because Unix socket paths
 * under it are limited to about 104 bytes; `devintern-` makes the worker's
 * stale temp sweep collect the ones a killed process left behind.
 */
const RUN_TEMP_DIR_PREFIX = "devintern-run-tmp-";

export interface RunTempDir {
  /** Real path of the directory (mode 0700). */
  path: string;
  /** Variables that point the agent and its tools at {@link path}. */
  env: Record<string, string>;
  /** Remove the directory. Safe to call more than once. */
  remove: () => void;
}

/**
 * Where per-run directories are created.
 *
 * On macOS the per-user temp tree must stay writable as a whole: Foundation
 * programs take it from `confstr`, not `TMPDIR`. The run directories go in
 * `/tmp` there, outside that grant, so one run still cannot delete another's.
 *
 * @param platform - Defaults to `process.platform`.
 */
export function runTempParent(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "/tmp" : tmpdir();
}

/** Directories not removed yet, for a process that exits while an agent works. */
const live = new Set<string>();
let exitHandlerInstalled = false;

function removeDir(path: string): void {
  // Retries: a process the run left behind may still be writing while it stops.
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  live.delete(path);
}

/** Remove what is left on `process.exit()` (Ctrl-C, a cancelled run). */
function installExitHandler(): void {
  if (exitHandlerInstalled) return;
  exitHandlerInstalled = true;
  process.on("exit", () => {
    for (const path of live) {
      try {
        removeDir(path);
      } catch {
        // The worker's stale temp sweep collects it.
      }
    }
  });
}

/** Create the private temp directory of one run. */
export function createRunTempDir(): RunTempDir {
  installExitHandler();
  // Sandboxes match canonical paths, and macOS's /tmp is a symlink.
  const path = realpathSync(mkdtempSync(join(runTempParent(), RUN_TEMP_DIR_PREFIX)));
  live.add(path);
  return {
    path,
    env: {
      TMPDIR: path,
      TMP: path,
      TEMP: path,
      // Claude Code replaces TMPDIR in its Bash tool with a per-user directory
      // under this one, which by default all of the user's sessions share.
      CLAUDE_CODE_TMPDIR: path,
      // zsh writes here-documents to $TMPPREFIX*, /tmp/zsh* by default.
      TMPPREFIX: join(path, "zsh"),
    },
    remove: () => removeDir(path),
  };
}
