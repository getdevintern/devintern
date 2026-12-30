import { mkdirSync, writeFileSync } from "fs";
import {
  AttachmentBudget,
  uniqueAttachmentTarget,
  warnAttachmentFailed,
} from "@devintern/task-trackers";
import { resolveAttachmentPath } from "./attachment-path";

/** One file attached to a task, and how to read it. */
export interface AttachmentFile {
  id: string;
  /**
   * Key of the saved file in the result, equal to the attachment's `content` in
   * the formatted task details, so the prompt can point at the local copy.
   */
  link: string;
  /** Preferred file names in order; the first usable one wins. */
  names: Array<string | undefined>;
  read: (budget: AttachmentBudget) => Promise<ArrayBuffer>;
}

/**
 * Save a task's attachments into `outputDir`. Files that share a name are all
 * kept, and one that cannot be saved is reported with a warning.
 *
 * @param budget - Limits shared by all attachment downloads of a run.
 * @returns Map of attachment link to local file path.
 */
export async function saveAttachments(
  files: AttachmentFile[],
  outputDir: string,
  budget: AttachmentBudget = new AttachmentBudget(),
): Promise<Map<string, string>> {
  const saved = new Map<string, string>();
  for (const { id, link, names, read } of files) {
    if (saved.has(link) || budget.isSkipped(link)) continue;
    try {
      const resolved = resolveAttachmentPath(outputDir, ...names);
      if (!resolved) throw new Error("unusable file name");
      const { filePath } = uniqueAttachmentTarget(resolved, saved);
      const buffer = await read(budget);
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(filePath, Buffer.from(buffer));
      saved.set(link, filePath);
    } catch (error) {
      budget.markSkipped(link, error);
      warnAttachmentFailed({ id, filename: names.find(Boolean) }, error);
    }
  }
  return saved;
}

/**
 * Save one file linked from a task's text into `outputDir`, under a name no file
 * in `saved` has, and add it to `saved`. A file over a limit is reported with a
 * warning; one that fails for another reason is skipped, which leaves its link.
 *
 * @param names - Preferred file names in order; the first usable one wins.
 * @param request - Sends the request with `signal` and throws on a response that
 *   is not the file.
 */
export async function saveLinkedAttachment(
  link: { url: string; names: Array<string | undefined> },
  outputDir: string,
  saved: Map<string, string>,
  budget: AttachmentBudget,
  request: (signal: AbortSignal) => Promise<Response>,
): Promise<void> {
  const { url, names } = link;
  if (saved.has(url) || budget.isSkipped(url)) return;
  const resolved = resolveAttachmentPath(outputDir, ...names);
  if (!resolved) return;
  const { filePath } = uniqueAttachmentTarget(resolved, saved);
  try {
    const buffer = await budget.download(request);
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(filePath, Buffer.from(buffer));
    saved.set(url, filePath);
  } catch (error) {
    if (budget.markSkipped(url, error)) {
      warnAttachmentFailed({ id: resolved.filename, filename: resolved.filename }, error);
    }
  }
}
