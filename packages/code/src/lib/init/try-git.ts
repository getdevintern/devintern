/** Read-only git probe used to prove the try-mode scan left the checkout alone. */

import { execFile } from "child_process";

/** `git status --porcelain` of `cwd`; empty when it is not a repository or git fails. */
export function gitStatusPorcelain(cwd: string): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", ["status", "--porcelain"], { cwd, timeout: 10_000 }, (error, stdout) =>
      resolve(error ? "" : stdout),
    );
  });
}
