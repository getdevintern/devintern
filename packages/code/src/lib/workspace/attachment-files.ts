/**
 * Limits and file naming for files people attach, to an ad-hoc task or to a
 * dashboard assistant message.
 */

import { extname } from "path";

/** Most files one ad-hoc task or chat message can carry. */
export const MAX_INJECTED_ATTACHMENTS = 10;

/** Largest single attached file, in bytes. */
export const MAX_INJECTED_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Largest total size of one task's or message's attached files, in bytes. */
export const MAX_INJECTED_ATTACHMENTS_TOTAL_BYTES = 25 * 1024 * 1024;

/** A file (screenshot, log, spec) handed to an agent. */
export interface InjectedAttachment {
  /** Original file name; sanitized before it touches the filesystem. */
  name: string;
  data: Uint8Array;
}

/**
 * A filesystem-safe version of an uploaded file name: no directories, no
 * leading dots, only portable characters, and at most 100 characters.
 */
export function sanitizeAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+/, "")
    .slice(-100);
  return cleaned || "attachment";
}

/** Unique sanitized names, in upload order (`a.png`, `a-2.png`, ...). */
export function uniqueAttachmentNames(attachments: readonly { name: string }[]): string[] {
  const used = new Set<string>();
  return attachments.map(({ name }) => {
    const safe = sanitizeAttachmentName(name);
    const ext = extname(safe);
    const stem = safe.slice(0, safe.length - ext.length);
    let candidate = safe;
    for (let suffix = 2; used.has(candidate.toLowerCase()); suffix++) {
      candidate = `${stem}-${suffix}${ext}`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}
