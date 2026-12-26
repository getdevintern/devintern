/**
 * Defuse text from tickets and agents before it is published in a commit
 * message or a pull request, where code hosts act on some of it.
 */

/**
 * Flatten provider-supplied text to one inert line. Issue titles are untrusted
 * (anyone who can trigger an error picks them), and commit messages and PR text
 * give some text a meaning: `@name` notifies, `fixes #12`, `fixes GH-12` and
 * `fixes <issue URL>` close an issue, `[skip ci]` and `***NO_CI***` skip
 * checks, `<…>` and `[…](…)` render as markup.
 */
export function inertLine(text: string): string {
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
const KEYWORD =
  "(?<![\\p{L}\\p{N}])(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|complet(?:e[sd]?|ing)|implement(?:s|ed|ing)?)(?![\\p{L}\\p{N}])";
const CLOSING_KEYWORD = new RegExp(KEYWORD, "giu");

/**
 * Put a zero-width space after the first letter of every closing keyword, so
 * the text reads the same and no parser sees the keyword. Run after
 * {@link inertLine}, which turns format characters such as U+200B into spaces.
 */
export function breakClosingKeywords(text: string): string {
  return text.replace(CLOSING_KEYWORD, (word) => `${word.charAt(0)}\u200B${word.slice(1)}`);
}

/** What GitHub and GitLab accept as an issue: `#1`, `owner/repo#1`, `GH-1`, an issue URL. */
const REFERENCE = "[\\s:]+(?:issues?\\s+)?[\\[(<*_]{0,4}(?:[\\w./-]*#\\d|GH-\\d|https?://\\S*/\\d)";
const CLOSING_REFERENCE = new RegExp(`${KEYWORD}(?=${REFERENCE})`, "giu");

/**
 * Break only the closing keywords that name an issue (`fixes #12`), so merging
 * cannot close it. The reference still links, and other text is unchanged.
 */
export function breakClosingReferences(text: string): string {
  return text.replace(CLOSING_REFERENCE, (word) => `${word.charAt(0)}\u200B${word.slice(1)}`);
}
