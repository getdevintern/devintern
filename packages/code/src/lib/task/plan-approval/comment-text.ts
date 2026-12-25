/**
 * A tracker comment as Markdown, with quoted and struck-out text still marked
 * as such. Reading an answer to a plan depends on those marks: the words in
 * them are not what the author says.
 */

import { convertADFToMarkdown } from "@devintern/task-trackers";
import TurndownService from "turndown";

import type { Comment } from "../../../types/task-tracker";

const STRUCK_TAGS = new Set(["S", "STRIKE", "DEL"]);

/** Markup whose meaning the plain-text body of an HTML comment loses. */
const QUOTED_OR_STRUCK = /<(?:blockquote|s|strike|del)\b|line-through/i;

const turndown = new TurndownService({ codeBlockStyle: "fenced", br: "" });
// The text is read and handed on, not rendered: `@dev_bot` stays as written.
turndown.escape = (text) => text;
turndown.addRule("struck", {
  filter: (node) =>
    STRUCK_TAGS.has(node.nodeName) || /line-through/i.test(node.getAttribute("style") ?? ""),
  replacement: (content) => `~~${content}~~`,
});

function htmlToMarkdown(html: string): string {
  // Asana wraps a comment in `<body>` and breaks lines with plain newlines,
  // which HTML would collapse into spaces.
  const source = /^\s*<body\b/i.test(html) ? html.trim().replace(/\r?\n/g, "<br>") : html;
  return turndown.turndown(source);
}

/** A comment as plain text or Markdown, whatever format the tracker stores. */
export function commentText({
  body,
  renderedBody,
}: Pick<Comment, "body" | "renderedBody">): string {
  // Asana and Azure DevOps store HTML and give its bare text as the body.
  const text =
    typeof body === "string" && renderedBody && QUOTED_OR_STRUCK.test(renderedBody)
      ? htmlToMarkdown(renderedBody)
      : convertADFToMarkdown(body);
  return text.trim();
}
