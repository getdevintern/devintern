/**
 * Detect that the AI provider refused the network a request came from
 * ({@link AgentHarness.classifyProviderBlock}). Neither a usage limit nor a
 * task failure: it clears when the host's network, VPN or proxy changes.
 *
 * Agents quote this message (this repository contains it), so only the CLI's
 * own report of how the run ended counts: the failed result event, or, for a
 * plain-text run, the line the output ends with.
 */

import type { HarnessLimitExit } from "./limit-types.js";
import { outputLines } from "./output-lines.js";
import { finalLines } from "./usage-limit-at-exit.js";

const CLAUDE_BLOCKED_MESSAGE =
  /^API Error: Request blocked before it reached Anthropic's API \(HTTP 403\)/;

/** The blocked-network error that ended a failed Claude Code run, if one did. */
export function classifyClaudeProviderBlock(exit: HarnessLimitExit): string | undefined {
  if (exit.exitCode === 0) return undefined;
  const ended = exit.events?.events.filter((event) => event.type !== "rate-limit").at(-1);
  if (ended) {
    if (ended.type !== "turn-failed") return undefined;
    if (ended.apiStatus !== undefined && ended.apiStatus !== 403) return undefined;
    const message = ended.message.trim();
    return CLAUDE_BLOCKED_MESSAGE.test(message) ? message : undefined;
  }
  // No turn result: read what the CLI itself wrote last.
  const streams = exit.events
    ? [exit.events.rawStdout, exit.events.rawStderr]
    : [exit.stdout, exit.stderr];
  for (const stream of streams) {
    const last = outputLines(finalLines(stream, 1))[0]?.normalized.trim();
    if (last && CLAUDE_BLOCKED_MESSAGE.test(last)) return last;
  }
  return undefined;
}
