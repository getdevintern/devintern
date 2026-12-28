/**
 * Attachment transfer for the Jira Cloud REST API v3 client: uploading a local
 * file to an issue, downloading attachments to disk, and finding attachment
 * links embedded in rendered issue content.
 *
 * Extracted from `./jira.ts`. Every function takes the client's
 * {@link JiraConnection}, which pins credentialed fetches to the Jira site.
 */

import { mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { fetchWithRetry, redactText } from "@devintern/utils";
import { uniqueAttachmentTarget } from "./attachment-target.ts";
import type { JiraConnection } from "./jira-connection.ts";
import { mimeTypeFromFilename } from "./mime.ts";

export interface JiraAttachment {
  id: string;
  filename: string;
  size: number;
  mimeType: string;
  content: string;
  thumbnail?: string;
  created: string;
  author: { displayName: string };
}

/** Attachment metadata fields read from `GET /rest/api/3/attachment/{id}`. */
type AttachmentMetadata = Partial<
  Pick<JiraAttachment, "filename" | "size" | "mimeType" | "created" | "author">
>;

/** Matches `/rest/api/[2|3]/attachment/content/[id]` links, relative or absolute. */
const ATTACHMENT_URL_PATTERN =
  /(?:https?:\/\/[^/\s]+)?\/rest\/api\/[23]\/attachment\/content\/(\d+)/g;

/**
 * Upload a local file as an attachment on a Jira issue.
 *
 * @throws When the upload request fails.
 */
export async function uploadAttachment(
  connection: JiraConnection,
  issueKey: string,
  filePath: string,
  options?: { filename?: string; mimeType?: string },
): Promise<void> {
  const filename = options?.filename || path.basename(filePath);
  const mimeType = options?.mimeType || mimeTypeFromFilename(filename);
  const bytes = new Uint8Array(readFileSync(filePath));
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: mimeType }), filename);

  const response = await fetchWithRetry(
    `${connection.apiBaseUrl}/issue/${encodeURIComponent(issueKey)}/attachments`,
    {
      method: "POST",
      headers: {
        Authorization: await connection.authHeader(),
        "X-Atlassian-Token": "no-check",
        Accept: "application/json",
      },
      body: form,
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to upload attachment to ${issueKey}: ${response.status} ${errorText}`);
  }
}

/**
 * Attachment ids already reported as failed, per result map. A pasted image is
 * usually both attached and embedded, so the two passes of a run, which share
 * the map, try it twice.
 */
const reportedFailures = new WeakMap<ReadonlyMap<string, string>, Set<string>>();

/**
 * Text from Jira or an error, safe for one line of terminal output: no URLs
 * (they may be signed), credentials or control characters.
 */
function printable(text: string): string {
  return redactText(text.replace(/\bhttps?:\/\/[^\s"']+/gi, "[url]"))
    .replace(/\p{C}+/gu, " ")
    .trim()
    .slice(0, 200);
}

function httpError(response: Response): Error {
  return new Error(`HTTP ${response.status} ${response.statusText}`.trim());
}

function failureReason(error: unknown): string {
  // The message quotes the URL, which for a redirect can be a signed path.
  if ((error as { code?: unknown } | null)?.code === "ERR_INVALID_URL") return "invalid URL";
  return printable(error instanceof Error ? error.message : String(error)) || "unknown error";
}

/** Print one warning per attachment that could not be downloaded in this run. */
function warnDownloadFailed(
  downloaded: ReadonlyMap<string, string>,
  attachment: { id: string; filename?: string },
  error: unknown,
): void {
  const reported = reportedFailures.get(downloaded) ?? new Set<string>();
  if (reported.has(attachment.id)) return;
  reportedFailures.set(downloaded, reported.add(attachment.id));
  const name = printable(attachment.filename ?? "") || attachment.id;
  console.warn(`⚠️  Could not download attachment ${name}: ${failureReason(error)}`);
}

/**
 * Download a JIRA attachment to a local directory.
 *
 * @param downloaded - Attachments already saved in this run, whose files are kept
 * @returns Absolute path to the downloaded file
 * @throws When download or write fails
 */
export async function downloadAttachment(
  connection: JiraConnection,
  attachment: JiraAttachment,
  outputDir: string,
  downloaded: ReadonlyMap<string, string> = new Map(),
): Promise<string> {
  if (connection.verbose) {
    console.log(`📎 Downloading attachment: ${attachment.filename}...`);
  }

  mkdirSync(outputDir, { recursive: true });

  // Sanitize filename to avoid path traversal and filesystem issues
  const sanitizedFilename = attachment.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const { filePath: localPath } = uniqueAttachmentTarget(
    { filename: sanitizedFilename, filePath: path.join(outputDir, sanitizedFilename) },
    downloaded,
  );

  const response = await connection.fetchFromSite(attachment.content);

  if (!response.ok) {
    throw httpError(response);
  }

  const buffer = await response.arrayBuffer();
  writeFileSync(localPath, Buffer.from(buffer));

  if (connection.verbose) {
    console.log(`✅ Downloaded attachment to: ${localPath}`);
  }
  return localPath;
}

/**
 * Download an issue's attachments, skipping any that fail with a warning.
 *
 * @param attachments - The issue's attachment metadata
 * @returns Map of JIRA content URL to local file path
 */
export async function downloadAttachmentList(
  connection: JiraConnection,
  issueKey: string,
  attachments: JiraAttachment[],
  outputDir: string,
): Promise<Map<string, string>> {
  const attachmentMap = new Map<string, string>();

  if (attachments.length === 0) {
    if (connection.verbose) {
      console.log(`📎 No attachments found for ${issueKey}`);
    }
    return attachmentMap;
  }

  if (connection.verbose) {
    console.log(`📎 Found ${attachments.length} attachments for ${issueKey}`);
  }

  for (const attachment of attachments) {
    try {
      const localPath = await downloadAttachment(connection, attachment, outputDir, attachmentMap);
      attachmentMap.set(attachment.content, localPath);
    } catch (error) {
      warnDownloadFailed(attachmentMap, attachment, error);
    }
  }

  if (connection.verbose) {
    console.log(
      `✅ Downloaded ${attachmentMap.size}/${attachments.length} attachments for ${issueKey}`,
    );
  }
  return attachmentMap;
}

/** Collect absolute attachment content URLs linked from HTML content. */
function findAttachmentUrls(htmlContent: string, siteUrl: string): Set<string> {
  const urls = new Set<string>();
  for (const match of htmlContent.matchAll(ATTACHMENT_URL_PATTERN)) {
    urls.add(match[0].startsWith("http") ? match[0] : `${siteUrl}${match[0]}`);
  }
  return urls;
}

function parseAttachmentMetadata(value: unknown): AttachmentMetadata {
  if (typeof value !== "object" || value === null) return {};
  const record = value as Record<string, unknown>;
  const author = record.author;
  return {
    filename: typeof record.filename === "string" ? record.filename : undefined,
    size: typeof record.size === "number" ? record.size : undefined,
    mimeType: typeof record.mimeType === "string" ? record.mimeType : undefined,
    created: typeof record.created === "string" ? record.created : undefined,
    author:
      typeof author === "object" &&
      author !== null &&
      typeof (author as { displayName?: unknown }).displayName === "string"
        ? (author as { displayName: string })
        : undefined,
  };
}

function attachmentIdFromUrl(url: string): string | undefined {
  return url.match(/\/attachment\/content\/(\d+)/)?.[1];
}

/**
 * Download one embedded attachment URL into `downloaded`, reading its metadata
 * first for the filename. A failure is reported and leaves the map unchanged.
 */
async function downloadEmbeddedAttachment(
  connection: JiraConnection,
  url: string,
  outputDir: string,
  downloaded: Map<string, string>,
): Promise<void> {
  const id = attachmentIdFromUrl(url);
  if (!id) return;

  let filename: string | undefined;
  try {
    const metadataResponse = await connection.fetchFromSite(url.replace("/content/", "/"));
    if (!metadataResponse.ok) throw httpError(metadataResponse);
    const metadata = parseAttachmentMetadata(await metadataResponse.json());
    filename = metadata.filename;

    // The same attachment under another URL form (REST version, OAuth gateway).
    // Checked only now: the metadata request proved that the URL is on the site.
    const saved = [...downloaded].find(([other]) => attachmentIdFromUrl(other) === id)?.[1];
    if (saved) {
      downloaded.set(url, saved);
      return;
    }

    const localPath = await downloadAttachment(
      connection,
      {
        id,
        filename: filename || `attachment-${id}`,
        content: url,
        size: metadata.size || 0,
        mimeType: metadata.mimeType || "application/octet-stream",
        created: metadata.created || new Date().toISOString(),
        author: metadata.author || { displayName: "Unknown" },
      },
      outputDir,
      downloaded,
    );
    downloaded.set(url, localPath);
  } catch (error) {
    warnDownloadFailed(downloaded, { id, filename }, error);
  }
}

/**
 * Download attachments referenced by URLs embedded in HTML content.
 *
 * @param htmlContent - HTML containing `/rest/api/.../attachment/content/` links
 * @param existingMap - Optional map to merge new downloads into
 */
export async function downloadAttachmentsFromContent(
  connection: JiraConnection,
  htmlContent: string,
  outputDir: string,
  existingMap?: Map<string, string>,
): Promise<Map<string, string>> {
  const attachmentMap = existingMap || new Map<string, string>();
  const urls = findAttachmentUrls(htmlContent, connection.siteUrl);

  if (urls.size === 0) {
    return attachmentMap;
  }

  if (connection.verbose) {
    console.log(`📎 Found ${urls.size} attachment URLs in content`);
  }

  for (const url of urls) {
    if (attachmentMap.has(url)) continue;

    await downloadEmbeddedAttachment(connection, url, outputDir, attachmentMap);
  }

  return attachmentMap;
}
