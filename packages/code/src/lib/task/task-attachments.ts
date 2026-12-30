/**
 * Download a task's attachments before the agent runs.
 */

import { AttachmentBudget, attachmentFailureReason } from "@devintern/task-trackers";
import type { AttachmentLimits } from "@devintern/task-trackers";
import type { DetailedRelatedIssue, FormattedTaskDetails } from "../../types/task-tracker";
import type { TaskTrackerClient } from "../trackers/client";

/**
 * Body to scan for embedded attachment URLs: the rendered HTML when the tracker
 * provides it, else the raw body of markdown-native trackers. Other raw formats
 * (Jira ADF objects) are skipped.
 */
function scannableBody(rendered: string | undefined, raw: unknown): string {
  return rendered || (typeof raw === "string" ? raw : "");
}

/**
 * Download direct attachments, then any referenced in the description, comments,
 * and related issues. A failure to read the direct attachments is reported, and
 * the run goes on without them.
 *
 * All downloads share one budget: a file that passes a size or time limit is
 * reported and skipped.
 *
 * Fills in `taskDetails.attachments` for trackers that list them separately.
 *
 * @returns Map of downloaded attachments to their local paths.
 */
export async function downloadTaskAttachments(input: {
  tracker: TaskTrackerClient;
  taskKey: string;
  taskDetails: FormattedTaskDetails;
  relatedIssues: DetailedRelatedIssue[];
  attachmentDir: string;
  /** Replaces the default limits (tests). */
  limits?: Partial<AttachmentLimits>;
}): Promise<Map<string, string>> {
  const { tracker, taskKey, taskDetails, relatedIssues, attachmentDir } = input;
  const budget = new AttachmentBudget(input.limits);

  let attachmentMap = new Map<string, string>();
  try {
    if (tracker.listAttachments) {
      taskDetails.attachments = await tracker.listAttachments(taskKey);
    }
    if (taskDetails.attachments.length > 0) {
      console.log(`\n📎 Downloading ${taskDetails.attachments.length} direct attachments...`);
      attachmentMap = await tracker.downloadAttachments(taskKey, attachmentDir, budget);
    }
  } catch (error) {
    console.warn(
      `⚠️  Could not read the attachments of ${taskKey}: ${attachmentFailureReason(error)}`,
    );
  }

  const content = [
    scannableBody(taskDetails.renderedDescription, taskDetails.description),
    ...taskDetails.comments.map((c) => scannableBody(c.renderedBody, c.body)),
    ...relatedIssues.map((i) => scannableBody(i.renderedDescription, i.description)),
  ]
    .filter(Boolean)
    .join("\n");

  if (content) {
    attachmentMap = await tracker.downloadAttachmentsFromContent(
      content,
      attachmentDir,
      attachmentMap,
      budget,
    );
  }

  return attachmentMap;
}
