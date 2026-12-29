import { redactText } from "@devintern/utils";

/**
 * Text from a tracker or an error, safe for one line of terminal output: no
 * URLs (they may be signed), credentials or control characters.
 */
function printable(text: string): string {
  return redactText(text.replace(/\bhttps?:\/\/[^\s"']+/gi, "[url]"))
    .replace(/\p{C}+/gu, " ")
    .trim()
    .slice(0, 200);
}

/** The error to throw for an attachment request that was answered with a failure status. */
export function attachmentHttpError(response: Response): Error {
  return new Error(`HTTP ${response.status} ${response.statusText}`.trim());
}

/** Why an attachment request failed, safe to print. */
export function attachmentFailureReason(error: unknown): string {
  // The message quotes the URL, which for a redirect can be a signed path.
  if ((error as { code?: unknown } | null)?.code === "ERR_INVALID_URL") return "invalid URL";
  return printable(error instanceof Error ? error.message : String(error)) || "unknown error";
}

/** Print the warning for one attachment that could not be downloaded. */
export function warnAttachmentFailed(
  attachment: { id: string; filename?: string },
  error: unknown,
): void {
  const name = printable(attachment.filename ?? "") || attachment.id;
  console.warn(`⚠️  Could not download attachment ${name}: ${attachmentFailureReason(error)}`);
}
