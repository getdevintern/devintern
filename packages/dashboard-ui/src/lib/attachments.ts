/**
 * Files picked or pasted into a form (a new task, an assistant message): the
 * limits, their validation, and the encodings the API takes.
 */

/** Mirror the server's attachment limits (`MAX_INJECTED_ATTACHMENT*`). */
export const MAX_TASK_ATTACHMENTS = 10;
export const MAX_TASK_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TASK_ATTACHMENTS_TOTAL_BYTES = 25 * 1024 * 1024;

/** A file picked or pasted into a form; only `name`/`size` are read before submit. */
export type DraftAttachment = Pick<File, "name" | "size"> & Partial<Pick<File, "arrayBuffer">>;

/** Human file size (`812 B`, `4.2 KB`, `3.1 MB`). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Why the attachments cannot be sent, or null when they fit the limits. */
export function attachmentsError(
  attachments: readonly DraftAttachment[] | undefined,
): string | null {
  const files = attachments ?? [];
  if (files.length > MAX_TASK_ATTACHMENTS) {
    return `Attach at most ${MAX_TASK_ATTACHMENTS} files.`;
  }
  const large = files.find((file) => file.size > MAX_TASK_ATTACHMENT_BYTES);
  if (large) {
    return `${large.name} is larger than ${formatBytes(MAX_TASK_ATTACHMENT_BYTES)}.`;
  }
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > MAX_TASK_ATTACHMENTS_TOTAL_BYTES) {
    return `Attachments add up to more than ${formatBytes(MAX_TASK_ATTACHMENTS_TOTAL_BYTES)}.`;
  }
  return null;
}

/** The files on the clipboard, with pasted screenshots given distinct names. */
export function pastedFiles(clipboard: Pick<DataTransfer, "files">): File[] {
  return Array.from(clipboard.files ?? []).map((file, index) =>
    file.name && file.name !== "image.png"
      ? file
      : new File([file], `pasted-${Date.now()}-${index + 1}.${file.type.split("/")[1] || "png"}`, {
          type: file.type,
        }),
  );
}

/** Base64 of a file's bytes, for a JSON request body. */
export async function fileToBase64(file: DraftAttachment): Promise<string> {
  if (!file.arrayBuffer) throw new Error(`could not read ${file.name}`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}
