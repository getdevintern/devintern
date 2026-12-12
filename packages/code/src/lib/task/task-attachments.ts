/**
 * Download a task's attachments before the agent runs.
 */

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
 * and related issues.
 *
 * @returns Map of downloaded attachments to their local paths.
 */
export async function downloadTaskAttachments(input: {
  tracker: TaskTrackerClient;
  taskKey: string;
  taskDetails: FormattedTaskDetails;
  relatedIssues: DetailedRelatedIssue[];
  attachmentDir: string;
}): Promise<Map<string, string>> {
  const { tracker, taskKey, taskDetails, relatedIssues, attachmentDir } = input;

  let attachmentMap = new Map<string, string>();
  if (taskDetails.attachments.length > 0) {
    console.log(`\n📎 Downloading ${taskDetails.attachments.length} direct attachments...`);
    attachmentMap = await tracker.downloadAttachments(taskKey, attachmentDir);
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
    );
  }

  return attachmentMap;
}
