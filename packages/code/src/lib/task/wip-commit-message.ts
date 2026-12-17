/**
 * The message of the commit that saves a stopped run's uncommitted work, and
 * its replacement once a later run delivers that work.
 */

import { rewordCommitMessages } from "../utils/confidential-commits";
import { implementationCommitMessage } from "./confidential";

const BODY = "Saved by DevIntern because the run stopped before delivering. Not reviewed.";

function subjectPrefix(taskKey: string): string {
  return `wip(${taskKey}): preserve unfinished work`;
}

/** Subject and body paragraph of the preservation commit. */
export function wipCommitMessage(taskKey: string, runId: number | undefined): [string, string] {
  const run = runId === undefined ? "" : ` from run #${runId}`;
  return [`${subjectPrefix(taskKey)}${run}`, BODY];
}

/** Whether `message` is a preservation commit message of exactly this task. */
export function isWipCommitMessage(message: string, taskKey: string): boolean {
  const prefix = subjectPrefix(taskKey);
  if (!message.startsWith(prefix)) return false;
  const rest = message.slice(prefix.length).replace(/^ from run #\d+/, "");
  // A commit hook may have appended trailers after the body.
  return rest.startsWith(`\n\n${BODY}`);
}

/**
 * Give the task's unpublished preservation commits the message of the ordinary
 * delivery commit, so finished work is not delivered as unreviewed WIP.
 * Best-effort: a failure is logged and the commits are delivered as they are.
 */
export async function rewordWipCommits(input: {
  taskKey: string;
  taskSummary: string;
  confidential: boolean;
  baseBranch?: string;
  cwd?: string;
}): Promise<void> {
  const result = await rewordCommitMessages({
    message: implementationCommitMessage(input.taskKey, input.taskSummary, input.confidential),
    shouldReword: (message) => isWipCommitMessage(message, input.taskKey),
    baseBranch: input.baseBranch,
    cwd: input.cwd,
  });
  if (!result.success) {
    console.warn(
      `⚠️  Could not reword the saved WIP commit message(s); delivering them as they are: ${result.error}`,
    );
  } else if (result.rewritten > 0) {
    console.log("✏️  Gave the saved WIP commit(s) the implementation commit message");
  }
}
