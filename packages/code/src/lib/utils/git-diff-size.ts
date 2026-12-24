/** Size of a branch's change, read from the local checkout. */

import { execFileSync } from "child_process";

/** Stats only: a diff this slow is not worth holding a run for. */
const TIMEOUT_MS = 10_000;

/**
 * Lines `HEAD` adds plus removes since it left the remote base branch, as the
 * code host counts them for a pull request. Binary files count as zero.
 *
 * @param baseBranch - Target branch name (may include the `origin/` prefix)
 * @param cwd - Repository working directory (defaults to the process cwd)
 * @returns The count, or `undefined` when git cannot tell
 */
export function countChangedLines(
  baseBranch: string,
  cwd: string = process.cwd(),
): number | undefined {
  const remoteBase = `refs/remotes/origin/${baseBranch.replace(/^origin\//, "")}`;
  try {
    const numstat = execFileSync(
      "git",
      ["diff", "--numstat", "--no-ext-diff", `${remoteBase}...HEAD`, "--"],
      { cwd, encoding: "utf-8", stdio: "pipe", timeout: TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
    );
    return numstat
      .split("\n")
      .flatMap((line) => line.split("\t", 2))
      .reduce((sum, count) => sum + (Number.parseInt(count, 10) || 0), 0);
  } catch {
    return undefined;
  }
}
