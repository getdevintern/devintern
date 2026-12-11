/**
 * Point attachment URLs in markdown at their downloaded copies.
 */

import path from "path";

const URL_REGEX = /https?:\/\/[^\s)"'\]]+/g;

/** Path to a downloaded file as written in the prompt saved at `outputPath`. */
export function localAttachmentPath(localPath: string, outputPath?: string): string {
  if (!outputPath) return localPath;
  // Forward slashes for markdown compatibility.
  return path.relative(path.dirname(outputPath), localPath).replace(/\\/g, "/");
}

/**
 * Replace every URL that has a downloaded copy with its local path. Only whole
 * URLs match, so a URL that merely starts with a downloaded one is kept.
 *
 * @param attachmentMap - Map of remote attachment URLs to local paths
 * @param outputPath - Output file path for relative links
 */
export function linkLocalAttachments(
  markdown: string,
  attachmentMap: Map<string, string> | undefined,
  outputPath?: string,
): string {
  if (!attachmentMap?.size) return markdown;
  return markdown.replace(URL_REGEX, (url) => {
    const localPath = attachmentMap.get(url);
    return localPath ? localAttachmentPath(localPath, outputPath) : url;
  });
}
