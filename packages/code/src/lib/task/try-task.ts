/**
 * Tasks proposed by "Try it on this repo first" (`lib/init/try-mode.ts`). Their
 * files carry a frontmatter marker, so later steps recognize them by metadata
 * and never by the shape of the key.
 */

/** Value of the `sample:` frontmatter field in a try task file. */
export const TRY_SAMPLE_MARKER = "devintern-try";

/** Whether `raw` (a task's tracker payload) is a Markdown file with the try marker. */
export function isTryTask(task: { raw?: unknown }): boolean {
  const { raw } = task;
  if (typeof raw !== "object" || raw === null || !("frontmatter" in raw)) return false;
  const { frontmatter } = raw;
  return (
    typeof frontmatter === "object" &&
    frontmatter !== null &&
    "sample" in frontmatter &&
    frontmatter.sample === TRY_SAMPLE_MARKER
  );
}
