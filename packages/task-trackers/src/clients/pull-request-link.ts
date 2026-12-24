/**
 * Shared pieces of linking a pull or merge request to a ticket.
 */

export interface PullRequestLink {
  url: string;
  /** `PR #<n>: <title>`. */
  title: string;
}

/** First line of a link comment; marks it as DevIntern's own. */
export const PR_LINK_COMMENT_MARKER = "Pull request linked by DevIntern";

/** Body of the comment used where a ticket has nothing better than comments. */
export function pullRequestLinkComment(link: PullRequestLink): string {
  return `🔗 ${PR_LINK_COMMENT_MARKER}\n\n${link.title}\n${link.url}`;
}

/** Whether `text` contains `url` itself, not only a longer number (`/pull/1` in `/pull/12`). */
export function mentionsUrl(text: string, url: string): boolean {
  for (let at = text.indexOf(url); at !== -1; at = text.indexOf(url, at + 1)) {
    if (!/\d/.test(text.charAt(at + url.length))) return true;
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether a pull or merge request description references an issue of its own
 * repository in a way the host turns into a link: `#12` (with or without a
 * closing keyword), `owner/repo#12`, or the issue URL. Code and HTML comments
 * are not linked, so they do not count.
 */
export function referencesIssue(
  description: string,
  issue: { number: number; projectPath: string; projectUrl: string },
): boolean {
  const text = description.replace(/<!--[\s\S]*?-->|(`{3,}|~{3,})[\s\S]*?\1|`[^`\n]*`/g, " ");
  const number = `${issue.number}(?!\\w)`;
  const shorthand = `(?<![\\w./&-])(?:${escapeRegExp(issue.projectPath)})?#${number}`;
  const url = `${escapeRegExp(issue.projectUrl)}/(?:-/)?(?:issues|work_items)/${number}`;
  return new RegExp(`${shorthand}|${url}`, "i").test(text);
}
