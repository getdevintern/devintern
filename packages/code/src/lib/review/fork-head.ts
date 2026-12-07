/**
 * Name of the fork a PR's head branch lives in, or undefined when the branch
 * belongs to the base repository. `headRepo` is null for a deleted fork and
 * undefined in minimal payloads (treated as not a fork).
 */
export function forkHeadRepoName(
  headRepo: { full_name: string } | null | undefined,
  baseSlug: string,
): string | undefined {
  if (headRepo === null) return "an unavailable fork";
  if (headRepo && headRepo.full_name.toLowerCase() !== baseSlug.toLowerCase()) {
    return headRepo.full_name;
  }
  return undefined;
}
