import { z } from "zod";

import { collectDiscussion, readCommentPages } from "../change-discussion";
import type { ChangeComment, ChangeDiscussion } from "../change-discussion";
import { requestHost } from "../change-diff";
import { GitLabApi } from "./api";
import type { GitLabApiOptions } from "./api";

const mergeRequestSchema = z.object({ description: z.string().nullish() });

const noteSchema = z.object({
  id: z.number(),
  body: z.string(),
  author: z.object({ username: z.string() }).nullish(),
  created_at: z.string(),
  system: z.boolean(),
  internal: z.boolean().nullish(),
  confidential: z.boolean().nullish(),
  position: z
    .object({
      new_path: z.string().nullish(),
      old_path: z.string().nullish(),
      new_line: z.number().nullish(),
      old_line: z.number().nullish(),
    })
    .nullish(),
});

const discussionsSchema = z.array(z.object({ notes: z.array(noteSchema) }));

type GitLabNote = z.infer<typeof noteSchema>;

function toComment(note: GitLabNote): ChangeComment {
  const path = note.position?.new_path ?? note.position?.old_path;
  const line = note.position?.new_line ?? note.position?.old_line;
  return {
    id: `note-${note.id}`,
    kind: path ? "inline" : "conversation",
    author: note.author?.username ?? "unknown",
    createdAt: note.created_at,
    body: note.body,
    ...(path ? { path } : {}),
    ...(line ? { line } : {}),
  };
}

/**
 * Read one merge request's description and notes. System notes are activity,
 * not comments, and internal notes are for project members only, so neither is
 * returned.
 *
 * @param project - Numeric project id, or the full namespace path
 */
export function fetchGitLabMrDiscussion(
  options: GitLabApiOptions,
  project: string,
  iid: number,
  deadline: AbortSignal,
): Promise<ChangeDiscussion> {
  const api = new GitLabApi(options);
  const base = `/projects/${encodeURIComponent(project)}/merge_requests/${iid}`;
  const get = (path: string): Promise<Response> =>
    requestHost("GitLab", deadline, (signal) => api.request(path, { signal }, { maxRetries: 0 }));
  const description = async (): Promise<string> =>
    mergeRequestSchema.parse(await (await get(base)).json()).description ?? "";
  const notes = readCommentPages("1", async (page) => {
    const response = await get(`${base}/discussions?per_page=100&page=${page}`);
    const comments = discussionsSchema
      .parse(await response.json())
      .flatMap((discussion) => discussion.notes)
      .filter((note) => !note.system && !note.internal && !note.confidential)
      .map(toComment);
    return { comments, next: response.headers.get("x-next-page") || undefined };
  });

  return collectDiscussion({ name: "GitLab", deadline }, description(), [
    { label: "Comments", page: notes },
  ]);
}
