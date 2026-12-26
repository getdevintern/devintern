/** Markdown task an error-monitor provider hands to the fix pipeline. */

import { untrustedContentBlock } from "../prompts/untrusted-content";
import { errorMonitorTaskTitle } from "./error-monitor-title";

export interface ErrorMonitorTask {
  displayId: string;
  title: string;
  /** Origin named in the untrusted block's markers, such as `sentry issue`. */
  source: string;
  /** Error facts as reported by the provider; framed as untrusted content. */
  facts: string[];
  /** Epoch ms of the regression being handled; unset on the first run. */
  regressedAt?: number;
  /** Lines saying how to refer to the issue in commits and the summary. */
  referenceNote: string[];
}

export function errorMonitorTaskMarkdown(task: ErrorMonitorTask): string {
  return [
    `# ${errorMonitorTaskTitle(task.displayId, task.title)}`,
    "",
    "## Error",
    "",
    untrustedContentBlock(task.facts.join("\n"), task.source),
    "",
    "## Task",
    "",
    ...(task.regressedAt === undefined
      ? []
      : [
          `This issue was handled before, marked resolved, and regressed on ${new Date(task.regressedAt).toISOString()}.`,
          "Check why any earlier fix did not hold before changing code.",
          "",
        ]),
    "Reproduce the root cause of this error from the details above, implement the",
    "minimal fix in this repository, and add or adjust tests covering the failure",
    "path. Do not change unrelated behavior.",
    "",
    "Fix the cause, not the symptom. Do not catch and ignore the error, return a",
    "default or empty value, or skip the failing step, unless the code clearly treats",
    "that case as valid. If the error comes from invalid input or state (an unknown",
    "ID or code, a missing record, a malformed value), validate where it enters and",
    "reject it with a clear, specific error, so callers and users see what went wrong",
    "and error reporting still works: replace the crash, not the failure. If the",
    "correct behavior is a product decision the code does not settle, raise the",
    "explicit error and say in your summary what a person should decide.",
    "",
    ...task.referenceNote,
    "",
    "If the issue is already fixed, cannot be reproduced from this repository, or",
    "needs no code change, make no changes and explain why; the run is recorded as",
    "a successful no-op.",
    "",
  ].join("\n");
}
