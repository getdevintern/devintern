/**
 * Heading of the task an error-monitor provider generates. The pipeline reads
 * it as the task summary, so it ends up in the PR title (`[<task key>] <heading>`),
 * the commit message, and the PR body.
 */

/** Longest heading, in characters, before the issue title is cut. */
const MAX_HEADING_LENGTH = 140;

/**
 * Flatten provider-supplied text to one inert line. Issue titles are untrusted
 * (anyone who can trigger an error picks them), and commit messages and PR text
 * give some text a meaning: `@name` notifies, `fixes #12`, `fixes GH-12` and
 * `fixes <issue URL>` close an issue, `[skip ci]` and `***NO_CI***` skip
 * checks, `<…>` and `[…](…)` render as markup.
 */
function inertLine(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .replace(/@/g, "＠")
    .replace(/#/g, "＃")
    .replace(/\b(GH)-(?=\d)/gi, "$1\u2011")
    .replace(/:\/\//g, "\u2236//")
    .replace(/\*\*\*(NO_CI)\*\*\*/gi, "＊＊＊$1＊＊＊")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .trim();
}

/**
 * Words that GitHub, GitLab, Linear, Sentry, and Jira commit parsers read as "this
 * commit closes the issue that follows". Reference formats vary per tracker
 * (`ENG-123`, `PAY-9, AUTH-2`, ...), so the keyword is broken instead.
 */
const CLOSING_KEYWORD =
  /(?<![\p{L}\p{N}])(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|complet(?:e[sd]?|ing)|implement(?:s|ed|ing)?)(?![\p{L}\p{N}])/giu;

/**
 * Put a zero-width space after the first letter of every closing keyword, so
 * the text reads the same and no parser sees the keyword. Run after
 * {@link inertLine}, which turns format characters such as U+200B into spaces.
 */
function breakClosingKeywords(text: string): string {
  return text.replace(CLOSING_KEYWORD, (word) => `${word.charAt(0)}\u200B${word.slice(1)}`);
}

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
