/**
 * Machine-readable goal outcome the agent reports in its final response.
 *
 * A clean harness exit only means the agent stopped; it does not mean the
 * agent met its goal. Recurring automations in particular often finish with
 * "I didn't release … the test gate failed" and no repository changes, which
 * the pipeline would otherwise record as a successful no-op. The agent states
 * the outcome explicitly with one marker line next to its
 * `<!-- devintern:summary:start -->` briefing:
 *
 * ```
 * <!-- devintern:outcome status=blocked reason="unit test gate failed" -->
 * ```
 *
 * Agent output is untrusted, so parsing is strict: only a whole line that
 * matches the grammar counts, only within the final report, never inside a
 * code fence, and the reason is sanitized and bounded. Anything else is
 * ignored and the run keeps today's behavior.
 */
import {
  IMPLEMENTATION_SUMMARY_END as SUMMARY_END,
  IMPLEMENTATION_SUMMARY_START as SUMMARY_START,
} from "@devintern/agent-harness";

import { isEnvironmentError } from "../state/run-outcome";
import { finalReportBlock } from "./run-suggestions";
import type { RunFailure } from "../state/run-outcome";

/** Statuses the marker accepts. */
export type ImplementationOutcomeStatus = "done" | "noop" | "blocked" | "partial";

/** Parsed outcome marker. */
export interface ImplementationOutcome {
  status: ImplementationOutcomeStatus;
  /** Sanitized one-line reason, when the marker carried a non-empty one. */
  reason?: string;
}

/** Upper bound on a persisted outcome reason (runs.outcome_reason). */
export const OUTCOME_REASON_MAX_LENGTH = 300;

/**
 * Without a complete summary block, only this many trailing lines count as
 * the final report, so a marker quoted early in a long transcript is ignored.
 */
const TRAILING_REPORT_LINES = 40;

const OUTCOME_STATUSES: ReadonlySet<string> = new Set(["done", "noop", "blocked", "partial"]);

const MARKER_PATTERN = /^<!--\s*devintern:outcome\s+status=([a-z]+)(?:\s+reason="([^"]*)")?\s*-->$/;

/** Unfilled template placeholder such as `reason="<one line>"`. */
const PLACEHOLDER_PATTERN = /^<[^<>]*>$/;

/** Collapse whitespace, drop control characters, and bound the length. */
function sanitizeReason(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || PLACEHOLDER_PATTERN.test(cleaned)) return undefined;
  return cleaned.length > OUTCOME_REASON_MAX_LENGTH
    ? `${cleaned.slice(0, OUTCOME_REASON_MAX_LENGTH - 1)}…`
    : cleaned;
}

/** Parse one trimmed line as an outcome marker, or undefined when it is not one. */
function parseMarkerLine(line: string): ImplementationOutcome | undefined {
  const match = line.match(MARKER_PATTERN);
  if (!match || !OUTCOME_STATUSES.has(match[1])) return undefined;
  const status = match[1] as ImplementationOutcomeStatus;
  const reason = sanitizeReason(match[2]);
  return reason === undefined ? { status } : { status, reason };
}

/** Mark each line as inside or outside a fenced code block. */
export function classifyLines(lines: string[]): boolean[] {
  let fence: { marker: string; length: number } | undefined;
  return lines.map((line) => {
    const delimiter = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (
        delimiter &&
        delimiter[1][0] === fence.marker &&
        delimiter[1].length >= fence.length &&
        /^\s{0,3}([`~]{3,})\s*$/.test(line)
      ) {
        fence = undefined;
      }
      return true;
    }
    if (delimiter) {
      fence = { marker: delimiter[1][0], length: delimiter[1].length };
      return true;
    }
    return false;
  });
}

/**
 * Index of the first line of the final report: the start of the last complete
 * summary block, or the trailing window when the agent wrote no summary.
 */
function finalReportStart(lines: string[], fenced: boolean[]): number {
  let open: number | undefined;
  let lastComplete: number | undefined;
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const trimmed = line.trim();
    if (trimmed === SUMMARY_START) open = index;
    else if (trimmed === SUMMARY_END && open !== undefined) {
      lastComplete = open;
      open = undefined;
    }
  });
  return lastComplete ?? Math.max(0, lines.length - TRAILING_REPORT_LINES);
}

/**
 * Read the agent's outcome marker from its final report.
 *
 * The final report is the last complete summary block plus anything after it
 * (agents are told to put the marker right after the end marker), or the last
 * {@link TRAILING_REPORT_LINES} lines when there is no complete block. The last
 * valid marker in that region wins; malformed markers are ignored.
 *
 * @param output - Agent stdout (or the saved implementation summary file)
 * @returns The parsed outcome, or undefined when no valid marker is present
 */
export function parseImplementationOutcome(output: string): ImplementationOutcome | undefined {
  const lines = output.split(/\r?\n/);
  const fenced = classifyLines(lines);
  let outcome: ImplementationOutcome | undefined;
  for (let index = finalReportStart(lines, fenced); index < lines.length; index++) {
    if (fenced[index]) continue;
    outcome = parseMarkerLine(lines[index].trim()) ?? outcome;
  }
  return outcome;
}

/** Prefix of the `outcome_reason` recorded for a run escalated by a `blocked` marker. */
export const BLOCKED_OUTCOME_REASON_PREFIX = "blocked: ";

/**
 * Whether a recorded outcome reason comes from an agent-reported `blocked`
 * marker (as opposed to an incomplete handoff or another escalation).
 */
export function isBlockedOutcomeReason(reason: string | undefined): boolean {
  return reason?.startsWith(BLOCKED_OUTCOME_REASON_PREFIX) ?? false;
}

/**
 * Prefix of the `outcome_reason` recorded for a `partial` run whose agent
 * reported a gate failure as pre-existing on the base commit. That judgment is
 * the agent's own and nothing re-checks it, so these runs keep one stable,
 * queryable prefix (`outcome_reason LIKE 'partial: pre-existing on base:%'`)
 * for auditing, however the agent cased or spaced its reason.
 */
export const PRE_EXISTING_ON_BASE_REASON_PREFIX = "partial: pre-existing on base: ";

const PRE_EXISTING_ON_BASE_PATTERN = /^pre-existing on base\s*:\s*/i;

/** Whether a recorded `outcome_reason` marks a gate failure reported as pre-existing on base. */
export function isPreExistingOnBaseReason(reason: string | undefined): boolean {
  return reason?.startsWith(PRE_EXISTING_ON_BASE_REASON_PREFIX) === true;
}

/** Run status and recorded reason implied by a reported outcome. */
export interface OutcomeRunDisposition {
  status: "succeeded" | "escalated" | "failed";
  reason?: string;
}

/**
 * Map a reported outcome onto the run record.
 *
 * `blocked` escalates: the goal was not met and a human must act. `partial`
 * stays `succeeded` (some of the goal landed, and escalating would hide that
 * delivered work behind a failure state) but keeps the reason visible in
 * `outcome_reason`. No marker, `done`, and `noop` keep a plain success.
 */
export function outcomeRunDisposition(
  outcome: ImplementationOutcome | undefined,
): OutcomeRunDisposition {
  if (outcome?.status === "blocked") {
    return {
      status: "escalated",
      reason: `${BLOCKED_OUTCOME_REASON_PREFIX}${outcome.reason ?? "the agent reported that it could not meet the goal"}`,
    };
  }
  if (outcome?.status === "partial") {
    const preExisting = outcome.reason?.match(PRE_EXISTING_ON_BASE_PATTERN);
    if (outcome.reason && preExisting) {
      const detail = outcome.reason.slice(preExisting[0].length) || "gate failure";
      return { status: "succeeded", reason: `${PRE_EXISTING_ON_BASE_REASON_PREFIX}${detail}` };
    }
    return {
      status: "succeeded",
      reason: `partial: ${outcome.reason ?? "the agent reported that the goal was only partly met"}`,
    };
  }
  return { status: "succeeded" };
}

/** Prefix of the `outcome_reason` recorded for a no-change run the agent reported as `noop`. */
export const NOOP_OUTCOME_REASON_PREFIX = "noop: ";

/**
 * Outcome reason for a run accepted as a no-op on the agent's `noop` marker,
 * so those runs stay visible (`outcome_reason LIKE 'noop: %'`).
 */
export function noopOutcomeReason(outcome: ImplementationOutcome): string {
  return `${NOOP_OUTCOME_REASON_PREFIX}${outcome.reason ?? "the agent reported nothing to change"}`;
}

/** Prefix of the `outcome_reason` recorded for a run whose PR could not be created. */
export const PR_DELIVERY_FAILED_REASON_PREFIX = "pushed but PR creation failed: ";

/** Whether a recorded `outcome_reason` marks a run whose PR could not be created. */
export function isPrDeliveryFailedReason(reason: string | undefined): boolean {
  return reason?.startsWith(PR_DELIVERY_FAILED_REASON_PREFIX) === true;
}

/** Marks the `outcome_reason` of a deferred run that left secret-looking files uncommitted. */
export const WITHHELD_SECRETS_REASON_MARKER =
  "branch is not resumed automatically, secret-looking files may be uncommitted";

/**
 * Whether a recorded `outcome_reason` marks a deferred run whose branch must be
 * handed to a human: resuming it would carry the uncommitted secret-looking
 * files into a delivery commit.
 */
export function isWithheldSecretsReason(reason: string | undefined): boolean {
  return reason?.includes(WITHHELD_SECRETS_REASON_MARKER) === true;
}

/**
 * Apply a PR delivery failure to the disposition implied by the agent's outcome.
 *
 * A run that was asked to open a PR, pushed its branch, and then failed to
 * create the PR delivered nothing reviewable, so it must not count as a
 * success. It is recorded `failed`, like the other delivery halts (commit,
 * push), whichever way the agent reported its goal. An agent-reported
 * `blocked` outcome stays `escalated` (a human must act either way, and
 * session pickup keys off that reason) with the PR failure appended to its
 * reason. Retry policy is unchanged: it lives in the worker's actioned
 * bookkeeping, not in this status.
 *
 * @param disposition - Disposition from {@link outcomeRunDisposition}
 * @param prFailure - Message of the PR creation failure, when one happened
 */
export function deliveryRunDisposition(
  disposition: OutcomeRunDisposition,
  prFailure: string | undefined,
): OutcomeRunDisposition {
  if (prFailure === undefined) return disposition;
  const prReason = `${PR_DELIVERY_FAILED_REASON_PREFIX}${prFailure}`;
  if (disposition.status === "escalated") {
    return { status: "escalated", reason: `${disposition.reason}; ${prReason}` };
  }
  return { status: "failed", reason: prReason };
}

/**
 * Class of a run that delivered: an agent-reported `blocked` outcome is the
 * agent's. A PR the code host would not create is the environment when the
 * failure names credentials or the network, or when it is permanent (missing
 * code-host config, a 4xx validation error such as an existing PR): a re-run
 * cannot fix those, the user's setup must change. Anything else is
 * DevIntern's publish step. No cause is attached, so the reason keeps its
 * queryable prefix (`pushed but PR creation failed: …`).
 *
 * @param status - Disposition status
 * @param prFailure - PR creation failure message, when one happened
 * @param permanent - The PR creation failure was marked permanent
 */
export function deliveryDispositionFailure(
  status: "succeeded" | "escalated" | "failed",
  prFailure: string | undefined,
  permanent = false,
): RunFailure | undefined {
  if (status === "escalated") return { outcomeClass: "agent", stage: "implementation" };
  if (status !== "failed") return undefined;
  const environmental = prFailure !== undefined && (permanent || isEnvironmentError(prFailure));
  return { outcomeClass: environmental ? "environment" : "internal", stage: "publish" };
}

/**
 * Prompt instruction describing the marker; appended to the summary request.
 *
 * @param postsTicketComment - DevIntern posts the ticket comment, so being
 *   unable to post it is not a refused step
 */
export function implementationOutcomeInstructions(postsTicketComment: boolean): string {
  const commentException = postsTicketComment
    ? "\nPosting the ticket comment is DevIntern's job: never report blocked because you could not post it."
    : "";
  return `## Goal outcome
If you could not meet the goal, add one line right after the summary end marker:

<!-- devintern:outcome status=blocked reason="one line saying what stopped you" -->

Use status=blocked when a required gate failed (tests, lint, a build or release check),
a required step was refused (a push, a merge, a permission), or a dependency or data
source you needed was unavailable, so the goal was not met.${commentException}
Use status=partial when you met only part of the goal, and say what is missing.
A gate failure that is pre-existing on the base commit is not blocked. Confirm it by re-running
the failing gate on the base revision and checking that it fails with the same errors.
Export the base into a new, empty scratch directory, install dependencies there, and run the gate in it:
d=$(mktemp -d "\${TMPDIR:-/tmp}/base-check.XXXXXX") && git -C "$(git rev-parse --show-toplevel)" archive <base-sha> | tar -x -C "$d"
(use git merge-base HEAD with the base branch for the SHA; install with scripts disabled, such as bun install --ignore-scripts).
The -C form exports the whole repository even when you run it from a subdirectory. Install from the root of "$d",
then run the gate from the same relative subdirectory inside "$d" that you ran it from in your checkout.
Create a fresh directory for every check and never reuse one. Delete it with rm -rf "$d" when done.
Never use git stash, git checkout, git reset or git worktree add for this: the stash is shared
with the user and other tasks, and the sandbox blocks new worktrees. Seeing the same error in a file you did not modify is
enough only for a per-file rule such as a lint max-lines limit; type errors, import cycles,
build and test failures can come from your change in files you never touched, so re-run those.
If every failure reproduces unchanged on the base and making that gate pass is not the task's
goal, the task counts as complete: use status=partial with a reason that starts with pre-existing on base:
followed by one short sentence naming the failing check, like
pre-existing on base: the line limit check fails on foo.ts the same way on the base commit.
Describe how you confirmed it in the Verification section, not in the reason.
Use status=partial without that prefix only when part of the task's own work is left undone.
Use status=blocked if you cannot confirm this, or if the task's goal is to make that gate pass.
Finding nothing to do is not blocked. If you finish without changing any repository files,
always add an outcome line. When the work was already done or there was nothing to change, add
<!-- devintern:outcome status=noop reason="one line saying why nothing changed" -->
When you met the goal outside the repository (such as filing a ticket or writing a report), add
<!-- devintern:outcome status=done -->
Omit the line only when you met the goal and changed repository files.
The reason is shown to people as is: write one plain sentence, without commands, file system paths,
commit hashes or process details. Keep it on one line, under ${OUTCOME_REASON_MAX_LENGTH} characters, without double quotes.`;
}

/**
 * Cut what the agent wrote after its final report.
 *
 * Headless Claude Code keeps a session alive while background tasks it
 * started are still running: when one finishes after the agent's report, the
 * agent is woken by the notification and its reply ("this notice is from an
 * old monitor; my earlier summary stands") is appended to stdout. That reply
 * is not the report. Everything after the last complete summary block is
 * dropped except what belongs to the report: outcome marker lines and the
 * suggestions block ({@link finalReportBlock}). Output without a complete
 * summary block is returned unchanged: there is no reliable boundary to cut
 * at.
 *
 * @param output - Agent stdout
 * @returns The output ending at the last summary block, its outcome marker and suggestions
 */
export function trimAfterFinalReport(output: string): string {
  const lines = output.split(/\r?\n/);
  const fenced = classifyLines(lines);
  let open = false;
  let lastEnd: number | undefined;
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const trimmed = line.trim();
    if (trimmed === SUMMARY_START) open = true;
    else if (trimmed === SUMMARY_END && open) {
      lastEnd = index;
      open = false;
    }
  });
  if (lastEnd === undefined) return output;
  const block = finalReportBlock(lines);
  const kept = lines.slice(0, lastEnd + 1);
  let dropped = false;
  for (let index = lastEnd + 1; index < lines.length; index++) {
    const line = lines[index]!;
    const inBlock = block !== undefined && index >= block.start && index <= block.end;
    const isMarker = !fenced[index] && parseMarkerLine(line.trim()) !== undefined;
    if (inBlock || isMarker) {
      // One blank line before the block and before the first marker.
      if (index === block?.start || (isMarker && kept.length === lastEnd + 1)) kept.push("");
      kept.push(line);
    } else if (line.trim()) {
      dropped = true;
    }
  }
  return dropped ? `${kept.join("\n")}\n` : output;
}
