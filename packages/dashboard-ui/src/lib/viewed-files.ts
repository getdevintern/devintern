/**
 * Which files of a PR the reader has marked "Viewed", kept in this browser.
 * Each mark remembers a fingerprint of the file's diff, so a file whose patch
 * changed reads as unviewed again. Nothing is synced with the code host.
 */

import type { PrDiffFile } from "@/lib/agent-prs";
import type { PrDiffTarget } from "@/lib/routes";

/** Path to the fingerprint of the diff that was viewed. */
export type ViewedMarks = Record<string, string>;

const KEY_PREFIX = "devintern.dashboard.viewed:";

export function viewedStorageKey({ provider, instance, repo, number }: PrDiffTarget): string {
  return `${KEY_PREFIX}${provider}|${instance ?? ""}|${repo}#${number}`;
}

export const trialViewedStorageKey = (runId: number): string => `${KEY_PREFIX}trial|${runId}`;

/** FNV-1a: detects a changed patch; not a security boundary. */
function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    value = Math.imul(value ^ text.charCodeAt(i), 0x01000193);
  }
  return `${text.length}:${(value >>> 0).toString(36)}`;
}

/** Without a patch (binary, too large), only the file's metadata can change. */
export function fileFingerprint(file: PrDiffFile): string {
  return hash(
    file.patch ??
      [file.status, file.oldPath, file.additions, file.deletions, file.omitted].join("|"),
  );
}

function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function parseMarks(raw: string | null | undefined): ViewedMarks {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

/** Keep the marks when storage is full or blocked; they just do not persist. */
function save(key: string, marks: ViewedMarks): void {
  try {
    if (Object.keys(marks).length === 0) storage()?.removeItem(key);
    else storage()?.setItem(key, JSON.stringify(marks));
  } catch {
    // Quota exceeded or storage disabled.
  }
}

const load = (key: string): ViewedMarks => {
  try {
    return parseMarks(storage()?.getItem(key));
  } catch {
    return {};
  }
};

/**
 * Stored marks for this PR, dropping those whose file has a different diff now.
 * Marks of files that are not listed are kept.
 */
export function readViewedMarks(key: string, files: readonly PrDiffFile[]): ViewedMarks {
  const marks = load(key);
  let stale = false;
  for (const file of files) {
    if (Object.hasOwn(marks, file.path) && marks[file.path] !== fileFingerprint(file)) {
      delete marks[file.path];
      stale = true;
    }
  }
  if (stale) save(key, marks);
  return marks;
}

/** Mark or unmark one file, keeping what other tabs stored meanwhile. */
export function storeViewedMark(key: string, file: PrDiffFile, viewed: boolean): void {
  const marks = load(key);
  if (viewed) marks[file.path] = fileFingerprint(file);
  else delete marks[file.path];
  save(key, marks);
}

export function viewedPaths(files: readonly PrDiffFile[], marks: ViewedMarks): Set<string> {
  return new Set(files.filter((file) => Object.hasOwn(marks, file.path)).map((file) => file.path));
}
