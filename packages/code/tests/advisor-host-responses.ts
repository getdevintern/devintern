/**
 * Code host responses for the advisor's lookups: entries recorded from
 * `api.github.com` and `gitlab.com` in December 2026, cut down to the fields
 * around the ones that are read, and repeated with other ids.
 */

import { DAY, NOW } from "./advisor-fixture";

const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString().replace(".000Z", "Z");
const sha = (n: number) => n.toString(16).padStart(40, "a");

export const githubRepository = { id: 357728969, name: "web", default_branch: "main" };

export const githubRun = (commit: number, conclusion: string | null, attempt = 1) => ({
  id: 51_866_000_000 + commit,
  name: "CI",
  head_branch: "main",
  head_sha: sha(commit),
  event: "push",
  status: "completed",
  conclusion,
  run_attempt: attempt,
  created_at: at(1),
});

export const githubPull = (number: number, mergedDaysAgo: number | null, updated = 1) => ({
  number,
  state: "closed",
  title: `Change ${number}`,
  user: { login: "octo", type: "User" },
  merged_at: mergedDaysAgo === null ? null : at(mergedDaysAgo),
  updated_at: at(updated),
});

export const COMMENT_TEXT = "Please keep this helper private";

export const githubComment = (pull: number, login = "reviewer", body = COMMENT_TEXT) => ({
  id: 5_052_181_198,
  pull_request_url: `https://api.github.com/repos/acme/web/pulls/${pull}`,
  body,
  user: { login, id: 1, type: login.endsWith("[bot]") ? "Bot" : "User" },
  author_association: "COLLABORATOR",
  created_at: at(2),
});

export const gitlabProject = { id: 34675721, path: "web", default_branch: "main" };

export const gitlabPipeline = (commit: number, status: string) => ({
  id: 3_241_985_982,
  sha: sha(commit),
  ref: "main",
  status,
  source: "push",
  updated_at: at(1),
});

export const gitlabMergeRequest = (iid: number, mergedDaysAgo: number) => ({
  iid,
  state: "merged",
  merged_at: at(mergedDaysAgo),
  updated_at: at(1),
});

export const gitlabComment = (
  iid: number,
  author = { id: 7, username: "reviewer" },
  type: string | null = "DiffNote",
) => ({
  id: 6_693_096_369,
  action_name: "commented on",
  target_type: type ?? "Note",
  created_at: at(2),
  note: {
    id: 4_574_423_537,
    type,
    body: COMMENT_TEXT,
    author: { ...author, state: "active" },
    system: false,
    noteable_type: "MergeRequest",
    noteable_iid: iid,
  },
  author_username: author.username,
});

export const times = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index));
