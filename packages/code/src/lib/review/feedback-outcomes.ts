/**
 * What the agent did with each piece of review feedback.
 *
 * Every comment in the review prompt gets a short id. The agent ends its answer
 * with one machine-readable block that lists an outcome per id, and the code
 * host adapters turn the outcomes into reactions and replies. This module owns
 * the ids, the prompt text, the parser and the wording of the replies.
 */
import { z } from "zod";
import type { ProcessedReviewFeedback } from "../../types/github-webhooks";
import { parseAgentJsonObject } from "../agent/json";
import { recordRunStage } from "../state/run-recorder";
import type { AddressedCommentType } from "../state/worker-state";
import {
  cleanAgentExplanation,
  cleanAgentReply,
  neutralizeMarkup,
  stripControlSequences,
} from "./agent-text";
import { isBotFeedbackAuthor } from "./author-gate";
import { DASHBOARD_COMMENT_ID } from "./dashboard-feedback";

const BLOCK_START = "<!-- devintern:feedback:start -->";
const BLOCK_END = "<!-- devintern:feedback:end -->";
/** A block, or the rest of the output when the agent never closed it. */
const BLOCK_PATTERN =
  /<!--\s*devintern:feedback:start\s*-->([\s\S]*?)(?:<!--\s*devintern:feedback:end\s*-->|$)/g;

/** Hidden marker on every reply, so no entry point treats it as feedback. */
export const FEEDBACK_REPLY_MARKER = "<!-- devintern:feedback-reply -->";

/** All a confidential task's pull request says about an item that was not changed. */
export const CONFIDENTIAL_REPLY = "No change made; see the run on the worker's dashboard.";
const NO_EXPLANATION = "The agent made no changes and gave no explanation.";

/** Longest quote of the comment that a reply outside its thread answers. */
const MAX_QUOTE_CHARS = 200;

/** One comment, review body or dashboard request the agent was given. */
export interface FeedbackItem {
  /** Id DevIntern assigned for this run, for example `F2`. */
  id: string;
  kind: AddressedCommentType;
  /** Id of the comment or review on the code host. */
  sourceId: number;
  author: string;
  body: string;
}

const outcomeSchema = z.enum(["changed", "answered", "declined", "needs_input"]);
/**
 * Without a commit, `unreported` is an item the agent's block skipped and
 * `uncommitted` one it reported as changed.
 */
type FeedbackOutcome = z.infer<typeof outcomeSchema> | "unreported" | "uncommitted";

const entrySchema = z.object({
  id: z.string().trim(),
  outcome: outcomeSchema,
  reply: z.string().optional().catch(undefined),
});
const blockSchema = z.object({ items: z.array(z.unknown()) });

/** The outcome of one item; `reply` is the agent's cleaned text. */
export interface FeedbackResult {
  item: FeedbackItem;
  outcome: FeedbackOutcome;
  reply?: string;
}

/** What a run did with its feedback. */
export type FeedbackResolution = {
  /** Whether the run pushed a commit. */
  codeChanged: boolean;
  /** The task is confidential: no agent text may be posted. */
  confidential: boolean;
} & (
  | { kind: "itemized"; results: FeedbackResult[] }
  /** No usable block; `answer` is the agent's cleaned final answer. */
  | { kind: "unstructured"; items: FeedbackItem[]; answer?: string }
);

/** The resolution of a run nobody read the agent's answer of. */
export function unreportedResolution(codeChanged: boolean): FeedbackResolution {
  return { kind: "unstructured", codeChanged, confidential: false, items: [] };
}

/** Assign ids to everything in `feedback` that awaits an outcome, in a stable order. */
export function listFeedbackItems(feedback: ProcessedReviewFeedback): FeedbackItem[] {
  const sources: Array<Omit<FeedbackItem, "id">> = [];
  if (feedback.reviewBodyId !== undefined && feedback.reviewBody?.trim()) {
    sources.push({
      kind: "review_body",
      sourceId: feedback.reviewBodyId,
      author: feedback.reviewer,
      body: feedback.reviewBody,
    });
  }
  for (const { id, author, body } of feedback.otherReviewBodies ?? []) {
    sources.push({ kind: "review_body", sourceId: id, author, body });
  }
  for (const { id, reviewer, body } of feedback.comments) {
    sources.push({ kind: "review", sourceId: id, author: reviewer, body });
  }
  for (const { id, author, body } of feedback.conversationComments ?? []) {
    sources.push({ kind: "conversation", sourceId: id, author, body });
  }
  return sources.map((source, index) => ({ id: `F${index + 1}`, ...source }));
}

/** Prompt section that asks the agent for the outcome block. */
export function feedbackOutcomeInstructions(items: readonly FeedbackItem[]): string {
  return `## Outcome of each feedback item

Finish your final answer with exactly one block between these marker lines. List every
feedback id once: ${items.map((item) => item.id).join(", ")}.

${BLOCK_START}
{"items": [
  {"id": "<feedback id>", "outcome": "changed"},
  {"id": "<feedback id>", "outcome": "answered", "reply": "<your answer>"}
]}
${BLOCK_END}

- \`changed\`: you changed code for this item and committed it.
- \`answered\`: the item asks a question, and the answer needs no code change.
- \`declined\`: you decided against the suggestion.
- \`needs_input\`: you cannot decide without more information.

DevIntern posts \`reply\` to the reviewer, so it is required for the last three outcomes. Write
it as a complete answer in Markdown, under 150 words, and name the file and line where that
helps. For \`declined\` say why; for \`needs_input\` ask your question. Do not post it yourself.
The block must be valid JSON: escape quotes and line breaks inside \`reply\`.`;
}

/** The usable entries of one block, by item. An entry with an unknown id or outcome is ignored. */
function parseBlock(block: string, items: readonly FeedbackItem[]): Map<string, FeedbackResult> {
  const results = new Map<string, FeedbackResult>();
  let raw: unknown;
  try {
    raw = parseAgentJsonObject(block, "items");
  } catch {
    return results;
  }
  for (const value of blockSchema.safeParse(raw).data?.items ?? []) {
    const entry = entrySchema.safeParse(value).data;
    const item = entry && items.find((candidate) => candidate.id === entry.id);
    if (!item) continue;
    const reply = entry.outcome === "changed" ? undefined : cleanAgentReply(entry.reply ?? "");
    results.set(item.id, { item, outcome: entry.outcome, ...(reply ? { reply } : {}) });
  }
  return results;
}

/** Split the agent's stdout into its last usable block and the text around the blocks. */
function readAnswer(
  stdout: string,
  items: readonly FeedbackItem[],
): { reported: Map<string, FeedbackResult>; prose: string } {
  const plain = stripControlSequences(stdout);
  let reported = new Map<string, FeedbackResult>();
  for (const match of plain.matchAll(BLOCK_PATTERN)) {
    const parsed = parseBlock(match[1] ?? "", items);
    if (parsed.size > 0) reported = parsed;
  }
  return { reported, prose: withoutOutcomeBlock(plain) };
}

/** Agent output without its outcome blocks, or a code fence that only wrapped one. */
export function withoutOutcomeBlock(output: string): string {
  return output.replace(BLOCK_PATTERN, "").replace(/^```\w*[ \t]*\n\s*```[ \t]*$/gm, "");
}

/**
 * Decide what the run did with each item.
 *
 * A change claimed in a run without a commit is not believed: that item becomes
 * `uncommitted` and the others keep their outcome. When the block holds nothing
 * but such claims, the agent's final answer explains more and is used instead.
 * An item the block skipped counts as changed when code changed (as for a run
 * without a block), else as `unreported`.
 *
 * @param run - `stdout` is the agent's stdout alone; the combined output can echo the prompt
 */
export function resolveFeedback(run: {
  feedback: ProcessedReviewFeedback;
  stdout: string | undefined;
  codeChanged: boolean;
  confidential: boolean;
}): FeedbackResolution {
  const { codeChanged, confidential } = run;
  const items = listFeedbackItems(run.feedback);
  const { reported, prose } = readAnswer(run.stdout ?? "", items);
  const answer = cleanAgentExplanation(prose);
  const onlyFalseClaims =
    !codeChanged && [...reported.values()].every((result) => result.outcome === "changed");
  if (reported.size === 0 || (onlyFalseClaims && answer)) {
    return {
      kind: "unstructured",
      codeChanged,
      confidential,
      items,
      ...(answer ? { answer } : {}),
    };
  }
  return {
    kind: "itemized",
    codeChanged,
    confidential,
    results: items.map((item) => {
      const result = reported.get(item.id);
      if (!result) return { item, outcome: codeChanged ? "changed" : "unreported" };
      if (result.outcome === "changed" && !codeChanged) return { item, outcome: "uncommitted" };
      return result;
    }),
  };
}

/** Whether `item` is the request typed in the dashboard, which has its own reply. */
function isDashboardItem(item: FeedbackItem): boolean {
  return item.kind === "conversation" && item.sourceId === DASHBOARD_COMMENT_ID;
}

/** Whether `item` may get a text reply: people only, so two bots never talk to each other. */
function mayReplyTo(item: FeedbackItem): boolean {
  return !isDashboardItem(item) && !isBotFeedbackAuthor(item.author);
}

/** Results to answer with a text reply on the host. */
export function resultsToAnswer(resolution: FeedbackResolution): FeedbackResult[] {
  if (resolution.kind !== "itemized") return [];
  return resolution.results.filter(
    (result) => result.outcome !== "changed" && mayReplyTo(result.item),
  );
}

/** Whether the item's comment counts as changed, so it gets the host's "addressed" sign. */
export function isChanged(
  resolution: FeedbackResolution,
  kind: AddressedCommentType,
  sourceId: number,
): boolean {
  if (!resolution.codeChanged) return false;
  if (resolution.kind === "unstructured") return true;
  return resolution.results.some(
    ({ item, outcome }) =>
      outcome === "changed" && item.kind === kind && item.sourceId === sourceId,
  );
}

const REPLY_LEAD: Record<Exclude<FeedbackOutcome, "changed">, string> = {
  answered: "No change made.",
  declined: "No change made: the agent decided against this suggestion.",
  needs_input: "No change made yet: the agent needs more information.",
  unreported: "No change made. The agent gave no explanation for this comment.",
  uncommitted: "No change made: the agent reported a change, but this run has no commit for it.",
};

/**
 * Agent text ready to stand unquoted in a comment. A line that starts with a
 * slash command (`/merge`) would be executed by GitLab or a bot with the
 * worker's permissions, and an open code fence would swallow what follows.
 */
function embeddable(text: string): string {
  const inert = text.replace(/^([ \t]*)\/(?=[a-z])/gim, "$1\u200b/");
  let fence: string | undefined;
  for (const line of inert.split("\n")) {
    const delimiter = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!delimiter) continue;
    if (fence === undefined) fence = delimiter;
    else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
  }
  return fence === undefined ? inert : `${inert}\n${fence}`;
}

/** `lead` followed by the agent's text, which starts a new block when it is one. */
function withLead(lead: string, text: string): string {
  const body = embeddable(text.replace(/^no changes? (?:was |were )?made[.:]\s*/i, ""));
  return `${lead}${/^\s*(?:[-*+] |[#>|]|\d+[.)] |```|~~~)/.test(body) ? "\n\n" : " "}${body}`;
}

function replyText(result: FeedbackResult, confidential: boolean): string {
  if (confidential) return CONFIDENTIAL_REPLY;
  const { outcome, reply } = result;
  if (outcome === "uncommitted") return REPLY_LEAD.uncommitted;
  if (outcome === "changed" || outcome === "unreported") return REPLY_LEAD.unreported;
  if (reply) return withLead(REPLY_LEAD[outcome], reply);
  return outcome === "answered"
    ? REPLY_LEAD.unreported
    : `${REPLY_LEAD[outcome]} It gave no explanation.`;
}

/** The start of a comment on one quoted line, with mentions and markers neutralized. */
function quoteStart(body: string): string {
  const text = body
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const clipped =
    text.length > MAX_QUOTE_CHARS ? `${text.slice(0, MAX_QUOTE_CHARS).trimEnd()}…` : text;
  return `> ${neutralizeMarkup(clipped)}`;
}

const withMarker = (text: string): string => `${text}\n\n${FEEDBACK_REPLY_MARKER}`;

/**
 * One comment that answers `results`. Each answer follows a quote of its
 * comment, unless the reply sits in a thread and answers one comment only.
 */
export function renderReplies(
  results: readonly FeedbackResult[],
  confidential: boolean,
  { inThread = false }: { inThread?: boolean } = {},
): string {
  const [only] = results;
  if (inThread && only && results.length === 1) return withMarker(replyText(only, confidential));
  return withMarker(
    results
      .map((result) => `${quoteStart(result.item.body)}\n\n${replyText(result, confidential)}`)
      .join("\n\n"),
  );
}

/**
 * The one comment for a run that changed nothing and left no usable block, or
 * undefined when nobody is owed one (only bots, or only a dashboard request).
 */
export function renderUnstructuredReply(resolution: FeedbackResolution): string | undefined {
  if (resolution.kind !== "unstructured" || resolution.codeChanged) return undefined;
  if (!resolution.items.some(mayReplyTo)) return undefined;
  if (resolution.confidential) return withMarker(CONFIDENTIAL_REPLY);
  return withMarker(
    resolution.answer
      ? withLead(REPLY_LEAD.answered, resolution.answer)
      : `No change made. ${NO_EXPLANATION}`,
  );
}

/** What to tell whoever typed the run's request in the dashboard. */
export function dashboardOutcome(resolution: FeedbackResolution): {
  outcome: "addressed" | "no_changes";
  answer?: string;
} {
  const result =
    resolution.kind === "itemized"
      ? resolution.results.find(({ item }) => isDashboardItem(item))
      : undefined;
  if (resolution.codeChanged && (!result || result.outcome === "changed")) {
    return { outcome: "addressed" };
  }
  if (resolution.confidential) return { outcome: "no_changes", answer: CONFIDENTIAL_REPLY };
  const answer = resolution.kind === "unstructured" ? resolution.answer : result?.reply;
  return { outcome: "no_changes", ...(answer ? { answer: embeddable(answer) } : {}) };
}

const OUTCOME_VERB: Record<FeedbackOutcome, string> = {
  changed: "changed",
  answered: "answered",
  declined: "declined",
  needs_input: "asked about",
  unreported: "did not explain",
  uncommitted: "made no commit for",
};

/**
 * Outcome reason for the run, for example `answered 2 comments, no code change`.
 * Undefined for an ordinary run that changed code for everything.
 */
export function outcomeReason(resolution: FeedbackResolution): string | undefined {
  const { codeChanged } = resolution;
  if (resolution.kind === "unstructured") {
    return codeChanged ? undefined : "agent made no changes";
  }
  const counts = new Map<FeedbackOutcome, number>();
  for (const { outcome } of resolution.results) {
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  if (codeChanged && counts.size <= 1 && counts.has("changed")) return undefined;
  const parts = [...counts].map(
    ([outcome, count], index) =>
      `${OUTCOME_VERB[outcome]} ${count}${index === 0 ? ` comment${count === 1 ? "" : "s"}` : ""}`,
  );
  return [...parts, ...(codeChanged ? [] : ["no code change"])].join(", ");
}

/**
 * Keep the outcomes with the current run, for the dashboard (best effort).
 *
 * @returns The {@link outcomeReason} for the run
 */
export function recordFeedbackOutcomes(
  resolution: FeedbackResolution | undefined,
): string | undefined {
  const reason = resolution && outcomeReason(resolution);
  if (!reason) return undefined;
  const results = resolution.kind === "itemized" ? resolution.results : [];
  const report =
    resolution.kind === "unstructured"
      ? resolution.answer
      : results
          .filter(({ outcome }) => outcome !== "changed")
          .map((result) => `${quoteStart(result.item.body)}\n\n${replyText(result, false)}`)
          .join("\n\n");
  recordRunStage("implementation", {
    status: resolution.codeChanged ? "succeeded" : "skipped",
    summary: reason,
    detail: {
      ...(report ? { report } : {}),
      feedbackOutcomes: results.map(({ item, outcome }) => ({
        kind: item.kind,
        commentId: item.sourceId,
        outcome,
      })),
    },
  });
  return reason;
}
