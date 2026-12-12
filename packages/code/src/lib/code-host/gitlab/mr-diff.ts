import { z } from "zod";

import { MAX_DIFF_FILES, buildFilePatch, countPatchLines, requestHost } from "../change-diff";
import type { ChangeDiff, ChangeDiffFile, ChangeDiffStatus } from "../change-diff";
import { GitLabApi } from "./api";
import type { GitLabApiOptions } from "./api";

const PAGE_SIZE = 100;

const diffsSchema = z.array(
  z.object({
    old_path: z.string(),
    new_path: z.string(),
    new_file: z.boolean(),
    renamed_file: z.boolean(),
    deleted_file: z.boolean(),
    diff: z.string().nullish(),
    collapsed: z.boolean().nullish(),
    too_large: z.boolean().nullish(),
  }),
);

type GitLabDiffFile = z.infer<typeof diffsSchema>[number];

function statusOf(raw: GitLabDiffFile): ChangeDiffStatus {
  if (raw.new_file) return "added";
  if (raw.deleted_file) return "deleted";
  return raw.renamed_file ? "renamed" : "modified";
}

/** GitLab sends no line counts, so they come from the hunks when there are any. */
function toDiffFile(raw: GitLabDiffFile): ChangeDiffFile {
  const status = statusOf(raw);
  const file = {
    path: raw.new_path,
    ...(raw.renamed_file ? { oldPath: raw.old_path } : {}),
    status,
  };
  const hunks = raw.diff ?? "";
  if (hunks.startsWith("@@")) {
    return { ...file, ...countPatchLines(hunks), patch: buildFilePatch(file, hunks) };
  }
  const unknown = { ...file, additions: null, deletions: null };
  if (raw.too_large || raw.collapsed) return { ...unknown, omitted: "too-large" };
  if (/^Binary files /m.test(hunks)) return { ...unknown, omitted: "binary" };
  if (status === "renamed") return { ...file, additions: 0, deletions: 0, omitted: "no-content" };
  // An empty diff covers binary files, empty files, and mode changes alike.
  return { ...unknown, omitted: "unavailable" };
}

/**
 * Read one merge request's files.
 *
 * @param project - Numeric project id, or the full namespace path
 */
export async function fetchGitLabMrDiff(
  options: GitLabApiOptions,
  project: string,
  iid: number,
  deadline: AbortSignal,
): Promise<ChangeDiff> {
  const api = new GitLabApi(options);
  const base = `/projects/${encodeURIComponent(project)}/merge_requests/${iid}/diffs`;
  const files: ChangeDiffFile[] = [];
  let page = "1";
  while (page && files.length < MAX_DIFF_FILES) {
    const response = await requestHost("GitLab", deadline, (signal) =>
      api.request(`${base}?per_page=${PAGE_SIZE}&page=${page}`, { signal }, { maxRetries: 0 }),
    );
    files.push(...diffsSchema.parse(await response.json()).map(toDiffFile));
    page = response.headers.get("x-next-page") ?? "";
  }
  const moreFiles = Boolean(page) || files.length > MAX_DIFF_FILES;
  return {
    files: files.slice(0, MAX_DIFF_FILES),
    totalFiles: moreFiles ? null : files.length,
    moreFiles,
  };
}
