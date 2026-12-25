/**
 * Reading a person's answer to a posted plan from the ticket's comments.
 *
 * Only an unmistakable approval counts. A misread approval costs a wrong
 * implementation, a misread feedback comment costs one more plan.
 */

import { convertADFToMarkdown } from "@devintern/task-trackers";

import type { Comment } from "../../../types/task-tracker";
import { botMentionAliases } from "../../acquirers/mention-sweep";

const APPROVALS = new Set(["approve", "approved", "lgtm", "go ahead"]);

/** What people wrote on the ticket since the plan was posted. */
export type PlanAnswer =
  | { kind: "none" }
  | {
      kind: "approved";
      by: string;
      /** The lines after the approval, for the implementing agent. */
      instructions?: string;
    }
  | { kind: "feedback"; comments: Comment[] };

/** A comment as plain text or Markdown, whatever format the tracker stores. */
export function commentText(comment: Pick<Comment, "body">): string {
  return convertADFToMarkdown(comment.body).trim();
}

/** Drop a mention of the bot from the start of a line; other people's mentions stay. */
function withoutBotMention(line: string, aliases: readonly string[]): string {
  // `[@bot](https://…)` as Markdown trackers link a mention.
  const text = line.trim().replace(/^\[(@[^\]]+)\]\([^)]*\)/, "$1");
  const mention = /^@+([\w.-]+(?:\[bot\])?)/.exec(text);
  if (!mention) return text;
  const name = mention[1]!.toLowerCase().replace(/\[bot\]$/, "");
  const isBot =
    mention[1]!.toLowerCase().endsWith("[bot]") ||
    /^devintern|(?:^|[-_.])bot$/.test(name) ||
    aliases.some((alias) => alias.toLowerCase().replace(/^@|\[bot\]$/g, "") === name);
  if (!isBot) return text;
  const rest = text.slice(mention[0].length);
  // Display names can have a second word: "@DevIntern Bot approve".
  return rest.replace(/^ (?:bot|code|agent)(?=[\s,:])/i, "");
}

/** Whether a line is nothing but an approval word, give or take decoration. */
export function isApprovalLine(
  line: string,
  aliases: readonly string[] = botMentionAliases(),
): boolean {
  const bare = withoutBotMention(line, aliases)
    // Emoji shortcodes such as `:+1:`.
    .replace(/:[a-z0-9_+-]+:/gi, " ")
    // Punctuation and emoji around the words. A quote (`>`) or a struck-out
    // word (`~`) is not the author approving.
    .replace(/^[^\p{L}\p{N}>~]+|[^\p{L}\p{N}>~]+$/gu, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  return APPROVALS.has(bare);
}

/** Split an approving comment into its approval and what follows; null when it is not one. */
export function parseApproval(
  text: string,
  aliases?: readonly string[],
): { instructions?: string } | null {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first === -1 || !isApprovalLine(lines[first]!, aliases)) return null;
  const instructions = lines
    .slice(first + 1)
    .join("\n")
    .trim();
  return instructions ? { instructions } : {};
}

/**
 * The answer to a plan posted at `postedAt`: the newest comment decides, and
 * every newer comment is feedback when it does not approve.
 *
 * @param comments - Human comments, as the tracker client returns them. A
 *   comment without a readable time is ignored: it cannot be placed after the
 *   plan, and guessing could start an implementation nobody approved.
 */
export function readPlanAnswer(comments: readonly Comment[], postedAt: number): PlanAnswer {
  const newer = comments
    .map((comment) => ({ comment, at: Date.parse(comment.created) }))
    .filter(({ at }) => at > postedAt)
    // Trackers disagree on the order (Trello lists newest first).
    .sort((a, b) => a.at - b.at)
    .map(({ comment }) => comment);
  const newest = newer.at(-1);
  if (!newest) return { kind: "none" };
  const approval = parseApproval(commentText(newest));
  return approval
    ? { kind: "approved", by: newest.author, ...approval }
    : { kind: "feedback", comments: newer };
}
