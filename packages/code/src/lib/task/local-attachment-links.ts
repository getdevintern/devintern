/**
 * Point attachment URLs in markdown at their downloaded copies.
 */

import path from "path";

const URL_REGEX = /https?:\/\/[^\s)"'\]]+/g;

/**
 * Path to a downloaded file as written in a prompt. Always absolute: the agent
 * runs in the repository, not in the directory the prompt is saved to.
 */
export function localAttachmentPath(localPath: string): string {
  // Forward slashes for markdown compatibility.
  return path.resolve(localPath).replace(/\\/g, "/");
}

/**
 * Replace every URL that has a downloaded copy with its local path. Only whole
 * URLs match, so a URL that merely starts with a downloaded one is kept.
 *
 * @param attachmentMap - Map of remote attachment URLs to local paths
 */
export function linkLocalAttachments(
  markdown: string,
  attachmentMap: Map<string, string> | undefined,
): string {
  if (!attachmentMap?.size) return markdown;
  return markdown.replace(URL_REGEX, (url) => {
    const localPath = attachmentMap.get(url);
    return localPath ? localAttachmentPath(localPath) : url;
  });
}
