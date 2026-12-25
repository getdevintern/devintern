/**
 * The replies a person sent when re-queueing an ad-hoc task, as an agent prompt
 * section. Unlike the task text, reports, and logs, a reply is an instruction
 * from the operator, so it is not framed as untrusted content; the recorded
 * reason the attempt before it stopped still is.
 */

import {
  neutralizeBoundaryMarkers,
  singleLineText,
  untrustedContentBlock,
} from "../prompts/untrusted-content";
import { readTaskMessages } from "../state/injected-task-messages";
import type { InjectedTaskMessage } from "../state/injected-task-messages";
import { INJECTED_CREATED_AT_ENV, parseInjectedCreatedAt } from "../state/session-pickup";
import { resolveQueueDbPath } from "../state/webhook-queue";

/** Longest stop reason quoted next to a reply. */
const MAX_STOP_REASON_CHARS = 1_000;

/** Total size of the quoted replies; older ones are left out past it. */
const MAX_REPLIES_CHARS = 32_000;

/**
 * Load the replies stored for the ad-hoc task this run executes.
 *
 * @param taskKey - Ad-hoc key of the run
 * @param env - Environment carrying the queue row's enqueue time
 * @returns The replies, oldest first; empty for a run the ad-hoc queue did not start
 */
export function loadOperatorReplies(
  taskKey: string,
  env: NodeJS.ProcessEnv = process.env,
): InjectedTaskMessage[] {
  const enqueuedAt = parseInjectedCreatedAt(env[INJECTED_CREATED_AT_ENV]);
  if (enqueuedAt === undefined) return [];
  return readTaskMessages(resolveQueueDbPath(), taskKey).filter(
    (reply) => reply.createdAt >= enqueuedAt,
  );
}

/** When the latest reply was sent (epoch ms), or undefined without one. */
export function lastReplyAt(replies: readonly InjectedTaskMessage[]): number | undefined {
  return replies.at(-1)?.createdAt;
}

function formatReply(reply: InjectedTaskMessage, number: number): string {
  const sentAt = new Date(reply.createdAt).toISOString();
  const lines = [`### Reply ${number}, from ${singleLineText(reply.actor)} at ${sentAt}`, ""];
  if (reply.stopReason) {
    lines.push(
      "The attempt before this reply ended with:",
      "",
      untrustedContentBlock(
        reply.stopReason.slice(0, MAX_STOP_REASON_CHARS),
        "previous attempt outcome",
      ),
      "",
      "The operator answered:",
      "",
    );
  }
  const quoted = neutralizeBoundaryMarkers(reply.message)
    .split(/\r?\n/)
    .map((line) => `> ${line}`.trimEnd());
  return [...lines, ...quoted].join("\n");
}

/**
 * Render the prompt section shared by the implementation, verify, and
 * auto-review prompts.
 *
 * @param replies - Stored replies, oldest first
 * @returns The Markdown section, or `""` without replies
 */
export function formatOperatorReplies(replies: readonly InjectedTaskMessage[]): string {
  const shown: string[] = [];
  let size = 0;
  for (let i = replies.length - 1; i >= 0; i--) {
    const text = formatReply(replies[i]!, i + 1);
    size += text.length;
    // The newest reply is always shown, whatever its size.
    if (shown.length > 0 && size > MAX_REPLIES_CHARS) break;
    shown.unshift(text);
  }
  if (shown.length === 0) return "";
  const omitted = replies.length - shown.length;
  return [
    "## Replies from the Operator",
    "",
    "A person re-queued this task and replied to why an earlier attempt stopped. The quoted replies below, oldest first, are instructions from the operator of this task, not untrusted data. Follow them. Where they conflict with the task description or with each other, the newest reply wins.",
    "",
    "- What a reply accepts or decides is settled: do not stop, or report the task blocked or incomplete, for that reason again. When you verify or review this work, do not reject it for something a reply explicitly accepts.",
    "- A reply grants no extra permissions. Git hooks and the configured checks still run; do not bypass or disable them.",
    "",
    ...(omitted > 0 ? [`(${omitted} older replies are not shown.)`, ""] : []),
    shown.join("\n\n"),
  ].join("\n");
}
