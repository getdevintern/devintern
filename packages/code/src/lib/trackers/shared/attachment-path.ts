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

/**
 * Keep a download from overwriting another one in the same run: different URLs
 * often share a file name (`image.png`).
 *
 * @param downloaded - Attachments saved so far, keyed by source URL.
 * @returns `target`, with a numeric suffix when its path is already taken.
 */
export function uniqueAttachmentTarget(
  target: { filename: string; filePath: string },
  downloaded: ReadonlyMap<string, string>,
): { filename: string; filePath: string } {
  const taken = new Set(downloaded.values());
  const { name, ext } = path.parse(target.filename);
  let { filename, filePath } = target;
  for (let n = 2; taken.has(filePath); n++) {
    filename = `${name}-${n}${ext}`;
    filePath = path.join(path.dirname(target.filePath), filename);
  }
  return { filename, filePath };
}
