/**
 * Read the commit a pipeline stage is about to review.
 *
 * Verification and self-review run in a checkout the pipeline already
 * committed to, so `git rev-parse HEAD` is the commit their verdict describes.
 * A read failure is not an error: the stage simply records no SHA, and old or
 * unreadable records keep rendering the way they always have.
 */

import { execFileSync } from "child_process";

/**
 * Current `HEAD` commit for a working directory.
 *
 * @param cwd - Repository working directory (defaults to the process cwd)
 * @returns The full commit SHA, or `undefined` when git cannot report one
 */
export function readHeadSha(cwd: string = process.cwd()): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf-8",
      stdio: "pipe",
    }).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}
