import path from "path";

/**
 * Keep a download from overwriting another one in the same run: different URLs
 * often share a file name (`image.png`). Paths that differ only in case count as
 * equal, because they are one file on macOS and Windows.
 *
 * @param downloaded - Attachments saved so far, keyed by source URL.
 * @returns `target`, with a numeric suffix when its path is already taken.
 */
export function uniqueAttachmentTarget(
  target: { filename: string; filePath: string },
  downloaded: ReadonlyMap<string, string>,
): { filename: string; filePath: string } {
  const taken = new Set([...downloaded.values()].map((saved) => saved.toLowerCase()));
  const { name, ext } = path.parse(target.filename);
  let { filename, filePath } = target;
  for (let n = 2; taken.has(filePath.toLowerCase()); n++) {
    filename = `${name}-${n}${ext}`;
    filePath = path.join(path.dirname(target.filePath), filename);
  }
  return { filename, filePath };
}
