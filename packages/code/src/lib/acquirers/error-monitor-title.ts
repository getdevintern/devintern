/**
 * Heading of the task an error-monitor provider generates. The pipeline reads
 * it as the task summary, so it ends up in the PR title (`[<task key>] <heading>`),
 * the commit message, and the PR body.
 */

import { breakClosingKeywords, inertLine } from "../utils/inert-text";

/** Longest heading, in characters, before the issue title is cut. */
const MAX_HEADING_LENGTH = 140;

/** Cut at a word boundary when one is reasonably close, without splitting a code point. */
function truncate(text: string, maxLength: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  const head = chars.slice(0, maxLength - 1).join("");
  const space = head.lastIndexOf(" ");
  return `${(space > head.length * 0.6 ? head.slice(0, space) : head).trimEnd()}…`;
}

/**
 * @param displayId - Human-readable issue id, e.g. `DEVINTERN-DEMO-1`
 * @param title - Issue title as reported by the provider
 * @returns `<displayId>: <title>`, on one line and bounded in length
 */
export function errorMonitorTaskTitle(displayId: string, title: string): string {
  const id = inertLine(displayId);
  const rest = breakClosingKeywords(inertLine(title));
  // No closing keyword in front of the id. Sentry reads `fix|fixes|fixed|close|
  // closes|closed|resolve|resolves|resolved`, an optional colon, then a short id
  // as "this commit or PR resolves the issue", and with the GitHub integration an
  // issue can be marked resolved as soon as such a PR opens, staying resolved if
  // the PR is closed unmerged. The bare id stays for people to link the two.
  // Documented syntax:
  // https://docs.sentry.io/integrations/source-code-mgmt/github/#resolve-via-commit-or-pull-request
  // Full keyword list (`_fix_keywords`):
  // https://github.com/getsentry/sentry/blob/master/src/sentry/utils/groupreference.py
  return truncate(rest ? `${id}: ${rest}` : id, MAX_HEADING_LENGTH);
}
