/** `max_open_prs` in `[defaults]` and `[[repos]]` (enforced by `worker/open-pr-limit.ts`). */

import { readOptionalInteger } from "./config-readers";
import type { RepoConfig, WorkspaceConfig } from "./config-types";

/** An optional `max_open_prs` key: a non-negative integer, where `0` means no limit. */
export function optionalMaxOpenPrs(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): { maxOpenPrs?: number } {
  const maxOpenPrs = readOptionalInteger(table, "max_open_prs", label, errors, {
    min: 0,
    message: `${label}.max_open_prs must be a non-negative integer (0 means no limit).`,
  });
  return maxOpenPrs === undefined ? {} : { maxOpenPrs };
}

/** The limit in effect for a repository, or `undefined` when it has none. */
export function repoMaxOpenPrs(
  config: Pick<WorkspaceConfig, "defaults">,
  repo: Pick<RepoConfig, "maxOpenPrs">,
): number | undefined {
  // `0` disables the limit in both places.
  return (repo.maxOpenPrs ?? config.defaults.maxOpenPrs) || undefined;
}
