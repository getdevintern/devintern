/**
 * Abbreviated commit SHAs for the run detail page.
 *
 * Git prints full 40-character SHAs; people (and the run page) refer to the
 * first 8, which is what `git log --oneline` and GitHub use.
 */

const SHORT_SHA_LENGTH = 8;

/**
 * Abbreviate a commit SHA for display.
 *
 * @param sha - Full or already-short commit SHA
 * @param length - Characters to keep (default 8)
 */
export function shortSha(sha: string, length = SHORT_SHA_LENGTH): string {
  return sha.length <= length ? sha : sha.slice(0, length);
}
