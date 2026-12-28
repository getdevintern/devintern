import { mkdirSync, writeFileSync } from "fs";
import { uniqueAttachmentTarget, warnAttachmentFailed } from "@devintern/task-trackers";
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
  read: () => Promise<ArrayBuffer>;
}

/**
 * Save a task's attachments into `outputDir`. Files that share a name are all
 * kept, and one that cannot be saved is reported with a warning.
 *
 * @returns Map of attachment link to local file path.
 */
export async function saveAttachments(
  files: AttachmentFile[],
  outputDir: string,
): Promise<Map<string, string>> {
  const saved = new Map<string, string>();
  for (const { id, link, names, read } of files) {
    if (saved.has(link)) continue;
    try {
      const resolved = resolveAttachmentPath(outputDir, ...names);
      if (!resolved) throw new Error("unusable file name");
      const { filePath } = uniqueAttachmentTarget(resolved, saved);
      const buffer = await read();
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(filePath, Buffer.from(buffer));
      saved.set(link, filePath);
    } catch (error) {
      warnAttachmentFailed({ id, filename: names.find(Boolean) }, error);
    }
  }
  return saved;
}
