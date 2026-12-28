/**
 * Provider-neutral diff of one pull or merge request, as read for the
 * dashboard: the file shape each host reader returns, the size limits, and the
 * host request helper whose errors never carry credentials or host bodies.
 */

/** Most files listed for one change; the rest are only counted. */
export const MAX_DIFF_FILES = 300;
/** Largest single-file patch returned. */
export const MAX_DIFF_FILE_BYTES = 200 * 1024;
/** Patch bytes returned for one change, across all files. */
export const MAX_DIFF_TOTAL_BYTES = 2 * 1024 * 1024;
/** Time allowed to read one change, shared by every request it takes. */
export const DIFF_READ_TIMEOUT_MS = 45_000;

export type ChangeDiffStatus = "added" | "modified" | "deleted" | "renamed";

/**
 * Why a listed file has no patch:
 * - `binary`: binary content
 * - `no-content`: nothing textual changed (pure rename, mode change, empty file)
 * - `too-large`: over the per-file limit, here or on the host
 * - `budget`: the total limit was already used up by earlier files
 * - `unavailable`: the host did not send a usable patch
 */
export type ChangeDiffOmission = "binary" | "no-content" | "too-large" | "budget" | "unavailable";

export interface ChangeDiffFile {
  path: string;
  /** Previous path of a renamed file. */
  oldPath?: string;
  status: ChangeDiffStatus;
  /** Null when the host gives no count and sends no patch to count. */
  additions: number | null;
  deletions: number | null;
  /** One-file unified diff in git format. */
  patch?: string;
  omitted?: ChangeDiffOmission;
}

export interface ChangeDiff {
  files: ChangeDiffFile[];
  /** Changed files in the PR, or null when the host does not say. */
  totalFiles: number | null;
  /** True when the PR has more files than are listed. */
  moreFiles: boolean;
}

/** A code host request that failed; the message is safe to show to a browser. */
export class ChangeDiffHostError extends Error {
  /** @param status - HTTP status, when the host answered */
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

function hostStatusHint(status: number): string {
  if (status === 401) return "the configured token was rejected";
  if (status === 403) return "the token lacks access, or the rate limit is exhausted";
  if (status === 404) return "not found, or the configured token cannot see it";
  if (status === 429) return "rate limited; try again later";
  return "";
}

/**
 * Run one request against a code host.
 *
 * @param host - Display name used in errors
 * @param deadline - Abort signal for the whole diff read
 * @param send - Performs the request with the given abort signal
 * @throws {ChangeDiffHostError} on network failures and non-2xx answers
 */
export async function requestHost(
  host: string,
  deadline: AbortSignal,
  send: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  let response: Response;
  try {
    response = await send(deadline);
  } catch {
    throw new ChangeDiffHostError(`Could not reach ${host}.`);
  }
  if (response.ok) return response;
  const hint = hostStatusHint(response.status);
  throw new ChangeDiffHostError(
    `${host} answered ${response.status}${hint ? `: ${hint}` : ""}.`,
    response.status,
  );
}

/** Count added and removed lines in the hunks of a patch. */
export function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions++;
    else if (inHunk && line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

/** Added plus removed lines of a PR payload, or `undefined` unless it reports both. */
export function changedLinesFromPr(pr: {
  additions?: unknown;
  deletions?: unknown;
}): number | undefined {
  const { additions, deletions } = pr;
  if (typeof additions !== "number" || typeof deletions !== "number") return undefined;
  const lines = additions + deletions;
  return Number.isSafeInteger(lines) && lines >= 0 ? lines : undefined;
}

/** Add git headers to the bare hunks GitHub and GitLab send for one file. */
export function buildFilePatch(
  file: Pick<ChangeDiffFile, "path" | "oldPath" | "status">,
  hunks: string,
): string {
  const oldPath = file.oldPath ?? file.path;
  const header = [`diff --git a/${oldPath} b/${file.path}`];
  if (file.status === "added") header.push("new file mode 100644");
  if (file.status === "deleted") header.push("deleted file mode 100644");
  if (file.status === "renamed") header.push(`rename from ${oldPath}`, `rename to ${file.path}`);
  header.push(
    file.status === "added" ? "--- /dev/null" : `--- a/${oldPath}`,
    file.status === "deleted" ? "+++ /dev/null" : `+++ b/${file.path}`,
  );
  return `${header.join("\n")}\n${hunks.endsWith("\n") ? hunks : `${hunks}\n`}`;
}

/** Drop patches over the per-file or total limit, saying so on each file. */
export function applyDiffLimits(files: ChangeDiffFile[]): ChangeDiffFile[] {
  let used = 0;
  return files.map((file) => {
    if (file.patch === undefined) return file;
    const { patch, ...rest } = file;
    const bytes = Buffer.byteLength(patch);
    if (bytes > MAX_DIFF_FILE_BYTES) return { ...rest, omitted: "too-large" as const };
    if (used + bytes > MAX_DIFF_TOTAL_BYTES) return { ...rest, omitted: "budget" as const };
    used += bytes;
    return file;
  });
}
