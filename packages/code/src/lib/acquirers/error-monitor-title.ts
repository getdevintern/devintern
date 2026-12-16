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
 * @returns `Fix <displayId>: <title>`, on one line and bounded in length
 */
export function errorMonitorTaskTitle(displayId: string, title: string): string {
  const id = inertLine(displayId);
  const rest = inertLine(title);
  return truncate(rest ? `Fix ${id}: ${rest}` : `Fix ${id}`, MAX_HEADING_LENGTH);
}
