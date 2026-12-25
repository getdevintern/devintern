/** Cleaning text an agent or a ticket wrote before it is published on a PR or in a comment. */

import { redactSecrets, stripAnsi } from "../observability/worker-logs";

/** The text without terminal control sequences and other control characters. */
export function plainAgentText(text: string): string {
  return (
    stripAnsi(text.replace(/\r\n?/g, "\n"))
      // oxlint-disable-next-line no-control-regex -- removing control characters is the point
      .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "")
  );
}

/** No live `@` mentions, and no HTML comments (which could forge a `<!-- devintern:... -->` marker). */
export function neutralizeAgentText(text: string): string {
  return text.replace(/@(?!\u200b)/g, "@\u200b").replace(/<!--/g, "<\u200b!--");
}

/**
 * Text that stays inside the Markdown block it is placed in: on top of
 * {@link neutralizeAgentText}, no HTML tags (a `</details>` would close the
 * block, an open `<pre>` would swallow its end), and no line that starts a
 * heading or a code fence.
 */
export function containAgentText(text: string): string {
  return neutralizeAgentText(redactSecrets(plainAgentText(text)))
    .replace(/<(?=[a-z/!?])/gi, "<\u200b")
    .replace(/^([ \t]*)(#{1,6}(?=\s|$)|`{3,}|~{3,})/gm, "$1\\$2");
}
