/**
 * The working directories a session store may file a run under. A CLI records
 * the directory it was told to work in, which is not always the one it was
 * started in: `grok --cwd <dir>` files its session under `<dir>`, and OpenCode
 * v2 reads the directory from `$PWD` while v1 takes `--dir <dir>`.
 */

import { resolve } from "path";
import type { TaskEventContext } from "../limit-types.js";

/**
 * Where a run may have been recorded: its working directory, `$PWD`, and the
 * value of `flag` in its arguments, without duplicates.
 *
 * @param context - The run's arguments, working directory and environment
 * @param flag - The argument that names the working directory, e.g. `--cwd`
 */
export function workingDirectories(
  context: Pick<TaskEventContext, "args" | "cwd" | "env">,
  flag: string,
): string[] {
  const named = context.args.find((_, index) => context.args[index - 1] === flag);
  const candidates: (string | undefined)[] = [context.cwd, context.env.PWD, named];
  const used = candidates.filter((dir): dir is string => Boolean(dir?.trim()));
  return [...new Set(used.map((dir) => resolve(dir)))];
}
