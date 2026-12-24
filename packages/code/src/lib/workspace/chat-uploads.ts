/**
 * Files people attach to dashboard assistant messages, stored under
 * `<workspace>/assistant/uploads/<chatId>/<messageId>/`.
 *
 * They sit outside the chat directory so the assistant can read but never
 * rewrite them. An ad-hoc task whose text names one of these paths gets its own
 * copy (see `injected-enqueue.ts`): that is how a spec attached in the
 * Orchestrator reaches the agents implementing the plan.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { basename, join } from "path";

import { uniqueAttachmentNames } from "./attachment-files";
import type { InjectedAttachment } from "./attachment-files";

/** Uploads of one chat. */
export function chatUploadsDir(workspaceDir: string, chatId: string): string {
  return join(workspaceDir, "assistant", "uploads", chatId);
}

/**
 * Write one message's files (owner-only).
 *
 * @returns The stored names, in input order
 */
export function saveMessageUploads(
  workspaceDir: string,
  chatId: string,
  messageId: string,
  files: readonly InjectedAttachment[],
): string[] {
  if (files.length === 0) return [];
  const dir = join(chatUploadsDir(workspaceDir, chatId), messageId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const names = uniqueAttachmentNames(files);
  files.forEach((file, index) =>
    writeFileSync(join(dir, names[index]!), file.data, { mode: 0o600 }),
  );
  return names;
}

/** A regular file, not a link to something else. */
function isPlainFile(path: string): boolean {
  return existsSync(path) && lstatSync(path).isFile();
}

/** The chat uploads that `text` names by path, each once. */
export function referencedChatUploads(
  workspaceDir: string,
  text: string,
): { path: string; attachment: InjectedAttachment }[] {
  const root = join(workspaceDir, "assistant", "uploads");
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The name starts with a letter, digit or "-", so no segment can be "..".
  const pattern = new RegExp(
    `${escaped}/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[A-Za-z0-9-][A-Za-z0-9._-]*`,
    "g",
  );
  const found = new Set<string>();
  for (const [match] of text.matchAll(pattern)) {
    let path = match;
    // A path that ends a sentence picks up its period.
    while (path.endsWith(".") && !isPlainFile(path)) path = path.slice(0, -1);
    if (isPlainFile(path)) found.add(path);
  }
  return [...found].map((path) => ({
    path,
    attachment: { name: basename(path), data: readFileSync(path) },
  }));
}
