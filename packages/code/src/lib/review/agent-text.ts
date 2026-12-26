/**
 * Make agent output safe to store and to post on a pull request.
 *
 * The text is influenced by untrusted input (CI logs, review comments, ticket
 * text) and ends up where others, and their automation, can read it.
 */
import { extractImplementationSummary } from "../agent/implementation-summary";
import { redactSecrets, stripAnsi } from "../observability/worker-logs";

const MAX_AGENT_TEXT_CHARS = 1_500;

/** Text without live `@` mentions or HTML comments (which could forge a `<!-- devintern:... -->` marker). */
export function neutralizeMarkup(text: string): string {
  return text.replace(/@/g, "@\u200b").replace(/<!--/g, "<\u200b!--");
}

/** Text without terminal control sequences, and with `\n` line endings. */
export function stripControlSequences(text: string): string {
  return (
    stripAnsi(text.replace(/\r\n?/g, "\n"))
      // oxlint-disable-next-line no-control-regex -- removing control characters is the point
      .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "")
  );
}

/**
 * Clean the agent's final answer: no terminal control sequences, credentials,
 * live mentions, or HTML comments, and bounded in length. Only the marked
 * final block is kept when there is one, and a long text loses its start: the
 * conclusion and next step come last.
 *
 * @returns The cleaned text, or undefined when nothing is left
 */
export function cleanAgentExplanation(answer: string): string | undefined {
  const text = keepEnd(
    redactSecrets(extractImplementationSummary(stripControlSequences(answer))).trim(),
  );
  // After the cut, so it can never separate a neutralizer from what it guards.
  return text ? neutralizeMarkup(text) : undefined;
}

/**
 * Clean a reply the agent wrote for one comment. Like
 * {@link cleanAgentExplanation}, but a long reply keeps its start, where the
 * answer is.
 *
 * @returns The cleaned text, or undefined when nothing is left
 */
export function cleanAgentReply(reply: string): string | undefined {
  const text = redactSecrets(stripControlSequences(reply)).trim();
  if (!text) return undefined;
  const kept =
    text.length > MAX_AGENT_TEXT_CHARS ? `${text.slice(0, MAX_AGENT_TEXT_CHARS).trimEnd()}…` : text;
  return neutralizeMarkup(kept);
}

/** The last {@link MAX_AGENT_TEXT_CHARS}, starting on a whole line where one is near. */
function keepEnd(text: string): string {
  if (text.length <= MAX_AGENT_TEXT_CHARS) return text;
  const cut = text.length - MAX_AGENT_TEXT_CHARS;
  let tail = text.slice(cut);
  const newline = tail.indexOf("\n");
  if (text[cut - 1] !== "\n" && newline >= 0 && newline < MAX_AGENT_TEXT_CHARS / 2) {
    tail = tail.slice(newline + 1);
  }
  return `…${tail.trimStart()}`;
}

/** Every line quoted, so the text's Markdown cannot break out of its section. */
export function quoteExplanation(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}
