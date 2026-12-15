import { z } from "zod";

import { MAX_DIFF_FILES, MAX_DIFF_TOTAL_BYTES, requestHost } from "../change-diff";
import type { ChangeDiff, ChangeDiffFile, ChangeDiffStatus } from "../change-diff";

const API_URL = "https://api.bitbucket.org/2.0";
/** Raw diff bytes read from Bitbucket; headroom over what is returned. */
const MAX_RAW_BYTES = MAX_DIFF_TOTAL_BYTES * 2;

const sideSchema = z.object({ path: z.string() }).nullish();

const diffstatSchema = z.object({
  size: z.number().optional(),
  next: z.string().optional(),
  values: z.array(
    z.object({
      status: z.string(),
      lines_added: z.number(),
      lines_removed: z.number(),
      old: sideSchema,
      new: sideSchema,
    }),
  ),
});

type DiffstatEntry = z.infer<typeof diffstatSchema>["values"][number];

interface RawDiff {
  /** Per-file patches by path (the new path, or the old one for deletions). */
  patches: Map<string, string>;
  truncated: boolean;
}

function statusOf(status: string): ChangeDiffStatus {
  if (status === "added" || status === "renamed") return status;
  return status === "removed" ? "deleted" : "modified";
}

function chunkPath(chunk: string): string | undefined {
  const header = chunk.split(/^@@/m, 1)[0] ?? "";
  const match =
    /^rename to (.+)$/m.exec(header) ??
    /^\+\+\+ b\/(.+?)\t?$/m.exec(header) ??
    /^--- a\/(.+?)\t?$/m.exec(header) ??
    /^diff --git a\/.+ b\/(.+)$/m.exec(header);
  return match?.[1];
}

/** Read at most {@link MAX_RAW_BYTES}, then stop the transfer. */
async function readCapped(response: Response): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  while (bytes <= MAX_RAW_BYTES) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), truncated: false };
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return { text, truncated: true };
}

function splitRawDiff(text: string, truncated: boolean): RawDiff {
  const chunks = text.split(/^(?=diff --git )/m).filter((chunk) => chunk.startsWith("diff --git "));
  // The last chunk of a cut-off transfer is incomplete.
  if (truncated) chunks.pop();
  const patches = new Map<string, string>();
  for (const chunk of chunks) {
    const path = chunkPath(chunk);
    if (path) patches.set(path, chunk);
  }
  return { patches, truncated };
}

function toDiffFile(entry: DiffstatEntry, raw: RawDiff): ChangeDiffFile {
  const status = statusOf(entry.status);
  const path = entry.new?.path ?? entry.old?.path ?? "";
  const file: ChangeDiffFile = {
    path,
    ...(status === "renamed" && entry.old ? { oldPath: entry.old.path } : {}),
    status,
    additions: entry.lines_added,
    deletions: entry.lines_removed,
  };
  const patch = raw.patches.get(path);
  if (patch === undefined) return { ...file, omitted: raw.truncated ? "budget" : "unavailable" };
  if (/^@@/m.test(patch)) return { ...file, patch };
  if (/^(Binary files |GIT binary patch)/m.test(patch)) return { ...file, omitted: "binary" };
  return { ...file, omitted: "no-content" };
}

/**
 * Read one pull request: the file list from `diffstat`, the patches from the
 * raw diff.
 *
 * @param projectPath - `workspace/repository`
 */
export async function fetchBitbucketPrDiff(
  token: string,
  projectPath: string,
  prNumber: number,
  deadline: AbortSignal,
): Promise<ChangeDiff> {
  const base = `${API_URL}/repositories/${projectPath}/pullrequests/${prNumber}`;
  const get = (url: string, accept: string): Promise<Response> =>
    requestHost("Bitbucket", deadline, (signal) =>
      fetch(url, { signal, headers: { Authorization: `Bearer ${token}`, Accept: accept } }),
    );

  const entries: DiffstatEntry[] = [];
  let totalFiles: number | null = null;
  let next: string | undefined = `${base}/diffstat?pagelen=100`;
  while (next && entries.length < MAX_DIFF_FILES) {
    const page = diffstatSchema.parse(await (await get(next, "application/json")).json());
    entries.push(...page.values);
    totalFiles = page.size ?? totalFiles;
    // The token only ever goes to the Bitbucket API.
    next = page.next?.startsWith(`${API_URL}/`) ? page.next : undefined;
  }

  const body = await readCapped(await get(`${base}/diff`, "text/plain"));
  const raw = splitRawDiff(body.text, body.truncated);
  const listed = entries.slice(0, MAX_DIFF_FILES);
  const moreFiles = Boolean(next) || entries.length > listed.length;
  return {
    files: listed.map((entry) => toDiffFile(entry, raw)),
    totalFiles: totalFiles ?? (moreFiles ? null : listed.length),
    moreFiles,
  };
}
