import { z } from "zod";

import { MAX_DIFF_FILES, buildFilePatch, requestHost } from "../change-diff";
import type { ChangeDiff, ChangeDiffFile, ChangeDiffStatus } from "../change-diff";

const API_URL = "https://api.github.com";
const PAGE_SIZE = 100;

const pullSchema = z.object({ changed_files: z.number() });

const filesSchema = z.array(
  z.object({
    filename: z.string(),
    previous_filename: z.string().optional(),
    status: z.string(),
    additions: z.number(),
    deletions: z.number(),
    patch: z.string().optional(),
  }),
);

type GitHubDiffFile = z.infer<typeof filesSchema>[number];

function statusOf(status: string): ChangeDiffStatus {
  if (status === "added" || status === "renamed") return status;
  return status === "removed" ? "deleted" : "modified";
}

/**
 * GitHub leaves `patch` out for binary files, changes without text (both count
 * zero lines), and files too large to diff.
 */
function toDiffFile(raw: GitHubDiffFile): ChangeDiffFile {
  const status = statusOf(raw.status);
  const file: ChangeDiffFile = {
    path: raw.filename,
    ...(raw.previous_filename ? { oldPath: raw.previous_filename } : {}),
    status,
    additions: raw.additions,
    deletions: raw.deletions,
  };
  if (raw.patch !== undefined) return { ...file, patch: buildFilePatch(file, raw.patch) };
  if (raw.additions + raw.deletions > 0) return { ...file, omitted: "too-large" };
  return { ...file, omitted: status === "renamed" ? "no-content" : "binary" };
}

/**
 * Read one pull request's files.
 *
 * @param repo - `owner/name`
 */
export async function fetchGitHubPrDiff(
  token: string,
  repo: string,
  prNumber: number,
  deadline: AbortSignal,
): Promise<ChangeDiff> {
  const get = async (path: string): Promise<unknown> => {
    const response = await requestHost("GitHub", deadline, (signal) =>
      fetch(`${API_URL}/repos/${repo}/pulls/${prNumber}${path}`, {
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "devintern",
        },
      }),
    );
    return response.json();
  };

  const totalFiles = pullSchema.parse(await get("")).changed_files;
  const files: ChangeDiffFile[] = [];
  for (let page = 1; files.length < Math.min(totalFiles, MAX_DIFF_FILES); page++) {
    const batch = filesSchema.parse(await get(`/files?per_page=${PAGE_SIZE}&page=${page}`));
    files.push(...batch.map(toDiffFile));
    if (batch.length < PAGE_SIZE) break;
  }
  const listed = files.slice(0, MAX_DIFF_FILES);
  return { files: listed, totalFiles, moreFiles: totalFiles > listed.length };
}
