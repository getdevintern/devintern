import path from "path";

/**
 * Pick a local path for a downloaded attachment. Attachment titles and URLs are
 * user-controlled, so only the base name is used and the file must land
 * directly inside `outputDir`.
 *
 * @param candidates - Preferred names in order; the first usable one wins.
 * @returns The file name and path, or `null` when no candidate is usable.
 */
export function resolveAttachmentPath(
  outputDir: string,
  ...candidates: Array<string | undefined>
): { filename: string; filePath: string } | null {
  for (const candidate of candidates) {
    const filename = path.basename(candidate ?? "");
    if (!filename || filename === "." || filename === ".." || filename.includes("\0")) continue;
    const filePath = path.join(outputDir, filename);
    if (path.dirname(path.resolve(filePath)) !== path.resolve(outputDir)) continue;
    return { filename, filePath };
  }
  return null;
}
