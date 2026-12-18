/**
 * The message sent back to the host thread that delegated an ad-hoc task.
 *
 * Built from the same structured result `worker wait --json` / `task show`
 * report (`task-result.ts`), through the shared redaction, so it carries the
 * outcome, PR link, summary, verification caveats or error, and dashboard run
 * link without PR comments or other third-party text.
 */

import { redactText } from "@devintern/utils";

import type { DelegatedTaskOutcome, DelegatedTaskResult } from "../workspace/task-result";

const OUTCOME_LABELS: Record<DelegatedTaskOutcome, string> = {
  pr_opened: "PR opened",
  pr_updated: "PR updated",
  branch_pushed: "branch pushed (no PR)",
  no_changes: "no changes",
  failed: "failed",
  cancelled: "cancelled",
};

/** Inputs of {@link buildTaskThreadReportMessage}. */
export interface TaskThreadReportMessageInput {
  taskKey: string;
  title: string;
  result: DelegatedTaskResult;
}

/** A URL only when redaction leaves it intact, so a scrubbed credential is never sent. */
function redactedUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const redacted = redactText(url);
  return redacted === url ? url : undefined;
}

function singleLine(text: string): string {
  return redactText(text.replace(/\s+/g, " ").trim());
}

/**
 * Build the short, clearly labelled automated-result message for one settled
 * task. Every free-text field is redacted.
 *
 * @param input - Task identity and its recorded result
 */
export function buildTaskThreadReportMessage(input: TaskThreadReportMessageInput): string {
  const { taskKey, title, result } = input;
  const lines = [
    `[DevIntern automated result] ${taskKey} — ${singleLine(title)}`,
    `Outcome: ${OUTCOME_LABELS[result.outcome]}`,
  ];
  const prUrl = redactedUrl(result.prUrl);
  if (prUrl) lines.push(`PR: ${prUrl}`);
  if (result.error) lines.push(`Error: ${singleLine(result.error)}`);
  if (result.summary) {
    lines.push("Summary:", redactText(result.summary));
  }
  if (result.verification.length > 0) {
    lines.push("Verification caveats:");
    for (const caveat of result.verification) {
      lines.push(`- ${singleLine(caveat)}`);
    }
  }
  const dashboardUrl = redactedUrl(result.dashboardUrl);
  if (dashboardUrl) lines.push(`Run: ${dashboardUrl}`);
  return lines.join("\n");
}
