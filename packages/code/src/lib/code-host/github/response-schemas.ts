/**
 * Schemas for GitHub REST responses, parsed where the JSON enters the process.
 *
 * Only fields that callers cannot work without are required. The others fall
 * back per field, so one null or mistyped value does not discard the rest of a
 * payload, and unknown fields pass through untouched.
 */

import { z } from "zod";

import type { GitHubReviewComment, GitHubUser } from "../../../types/github-webhooks";
import type {
  ActionJob,
  CheckRun,
  CombinedStatus,
  FileContent,
  PullRequestFile,
  PullRequestInfo,
  PullRequestMergeResult,
  WorkflowRunSummary,
} from "./reviews-types";

const text = z.string().catch("");
const optionalText = z.string().optional().catch(undefined);
const nullableText = z.string().nullable().catch(null);
const id = z.number().catch(0);

/**
 * A GitHub response body that could not be parsed. A dedicated class so
 * classifiers do not mistake transport-looking words in the request path
 * (an owner or repo named `network`, `timeout`, ...) for a transient failure.
 */
export class GitHubUnexpectedResponseError extends Error {
  constructor(what: string) {
    super(`GitHub returned an unexpected response for ${what}`);
    this.name = "GitHubUnexpectedResponseError";
  }
}

/** A parser for one response body; throws when the body is unusable. */
export type BodyParser<T> = (body: unknown) => T;

/** Parse a body with `schema`, naming the request in the error when it is unusable. */
export function bodyParser<T>(schema: z.ZodType<T>, what: string): BodyParser<T> {
  return (body) => {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new GitHubUnexpectedResponseError(what);
    return parsed.data;
  };
}

/** An array of which only the elements matching `element` are kept. */
export function listOf<T>(element: z.ZodType<T>): z.ZodType<T[]> {
  return z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const parsed = element.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }),
  );
}

/**
 * One page of a list. `size` counts malformed elements too: pagination stops
 * on a short page, and dropping an element must not make a full page look short.
 */
export function pageOf<T>(element: z.ZodType<T>): z.ZodType<{ items: T[]; size: number }> {
  const items = listOf(element);
  return z.array(z.unknown()).transform((raw) => ({ items: items.parse(raw), size: raw.length }));
}

/** Error body of a failed REST call. `message` is whatever GitHub sent. */
const errorBodySchema = z.object({ message: z.unknown().optional() });

/** The detail to report for a failed call: the body's `message`, else the status text. */
export async function errorDetail(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => ({ message: "Unknown error" }));
  return String(errorBodySchema.safeParse(body).data?.message || response.statusText);
}

const loginSchema = z.looseObject({ login: z.string() });

export const authenticatedUserSchema = loginSchema;

export const botUserSchema = z.object({ login: z.string(), type: z.literal("Bot") });

const userSchema: z.ZodType<GitHubUser> = z.looseObject({
  login: z.string(),
  id,
  avatar_url: text,
  type: z.enum(["User", "Bot", "Organization"]).catch("User"),
});

/**
 * Head repository of a PR whose payload named none that can be read. Never
 * equal to a real `owner/repo`, so every fork guard treats the PR as a fork.
 * A null or missing value is not enough: some guards read those as same-repository.
 */
const unreadableHeadRepo = { full_name: "an unreadable head repository" };

export const pullRequestInfoSchema: z.ZodType<PullRequestInfo> = z.looseObject({
  number: id,
  title: text,
  body: nullableText,
  // An unreadable state is neither: open-only gates such as auto-merge skip
  // the PR, and checks for `closed` do not fire.
  state: z.enum(["open", "closed", "unknown"]).catch("unknown"),
  merged: z.boolean().optional().catch(undefined),
  merged_at: z.string().nullish().catch(undefined),
  // An unreadable head or head repository must not pass for "same repository":
  // the run would then push the head branch name to the base repository.
  head: z
    .looseObject({
      ref: text,
      sha: text,
      repo: z
        .looseObject({ full_name: z.string().min(1) })
        .nullish()
        .catch(unreadableHeadRepo),
    })
    .catch({ ref: "", sha: "", repo: unreadableHeadRepo }),
  base: z.looseObject({ ref: text, sha: text }).catch({ ref: "", sha: "" }),
  html_url: text,
  maintainer_can_modify: z.boolean().optional().catch(undefined),
  mergeable_state: optionalText,
  // An unreadable draft flag counts as a draft, so the PR is not auto-merged.
  draft: z
    .boolean()
    .nullish()
    .catch(true)
    .transform((draft) => draft ?? undefined),
  // Auto-merge refuses a PR that lists fewer files than this, so an unreadable
  // count becomes one that no file list can reach.
  changed_files: z
    .number()
    .nullish()
    .catch(Number.POSITIVE_INFINITY)
    .transform((count) => count ?? undefined),
  additions: z.number().optional().catch(undefined),
  deletions: z.number().optional().catch(undefined),
});

export const collaboratorPermissionSchema = z.object({
  permission: text,
  role_name: optionalText,
});

const reviewCommentFields = {
  pull_request_review_id: id,
  diff_hunk: text,
  path: text,
  position: z.number().nullable().catch(null),
  original_position: z.number().nullable().catch(null),
  line: z.number().nullable().catch(null),
  original_line: z.number().nullable().catch(null),
  start_line: z.number().nullable().catch(null),
  original_start_line: z.number().nullable().catch(null),
  side: z.enum(["LEFT", "RIGHT"]).catch("RIGHT"),
  start_side: z.enum(["LEFT", "RIGHT"]).nullable().catch(null),
  body: text,
  user: userSchema,
  created_at: text,
  updated_at: text,
  html_url: text,
  in_reply_to_id: z.number().optional().catch(undefined),
};

export const reviewCommentSchema: z.ZodType<GitHubReviewComment> = z.looseObject({
  id: z.number(),
  ...reviewCommentFields,
});

export const reviewSchema = z.looseObject({
  id: z.number(),
  state: text,
  body: nullableText,
  user: loginSchema,
  submitted_at: text,
});

/**
 * A page of reviews as the merge gate reads it. Strict: a dropped review, or one
 * whose author or state cannot be read, could be a change request the gate would
 * miss. Only an explicit `user: null` is a review without an author.
 */
export const reviewStatePageSchema = z.array(
  z.looseObject({
    state: z.string().min(1),
    user: z.looseObject({ login: z.string().min(1) }).nullable(),
  }),
);

export const issueCommentSchema = z.looseObject({
  id: z.number(),
  body: text,
  // Null for a deleted author. The comment stays: refusal dedup reads only `body`.
  user: loginSchema.nullable().catch(null),
  created_at: text,
  updated_at: text,
});

/** An issue comment as the marked-comment upsert reads it. */
export const markedCommentSchema = z.looseObject({
  id: z.number(),
  body: nullableText,
  user: loginSchema.nullable().catch(null),
});

export const reactionSchema = z.looseObject({ content: z.string(), user: loginSchema });

/**
 * The comment returned by a create or reply call. The write has already
 * happened, so an unreadable body falls back per field instead of throwing:
 * reporting a failure here would invite a retry that posts a duplicate.
 */
export const postedReviewCommentSchema: z.ZodType<GitHubReviewComment> = z.preprocess(
  (body) => (typeof body === "object" && body !== null ? body : {}),
  z.looseObject({
    ...reviewCommentFields,
    id,
    user: userSchema.catch({ login: "", id: 0, avatar_url: "", type: "User" }),
  }),
);

/** Web URL of a created comment, or `undefined` when the response has none. */
export function createdCommentUrl(body: unknown): string | undefined {
  return z.object({ html_url: z.string() }).safeParse(body).data?.html_url;
}

const commitStatusSchema = z.looseObject({
  id,
  state: text,
  context: optionalText,
  target_url: z.string().nullish().catch(undefined),
});

/** NaN never satisfies `count >= total`, so a missing total reads as incomplete. */
const totalCount = z.number().catch(Number.NaN);

export const combinedStatusSchema: z.ZodType<CombinedStatus> = z
  .looseObject({
    // Consumers treat every value other than `pending` and `success` alike.
    state: z.enum(["error", "failure", "pending", "success"]).catch("error"),
    total_count: totalCount,
    statuses: listOf(commitStatusSchema).optional().catch(undefined),
  })
  .transform(({ statuses, ...status }) =>
    statuses
      ? { ...status, statuses }
      : // Without the list, a `success` cannot be confirmed and must not read as green.
        { ...status, state: status.state === "success" ? "error" : status.state, statuses: [] },
  );

export const combinedStatusPageSchema = z.looseObject({
  total_count: totalCount,
  statuses: pageOf(commitStatusSchema),
});

const checkRunSchema: z.ZodType<CheckRun> = z.looseObject({
  id,
  name: text,
  // Anything but `completed` counts as pending, and a null conclusion as failing.
  status: text,
  conclusion: nullableText,
});

export const checkRunPageSchema = z.looseObject({
  total_count: totalCount,
  check_runs: pageOf(checkRunSchema),
});

const workflowRunSchema: z.ZodType<WorkflowRunSummary> = z.looseObject({
  id,
  name: optionalText,
  status: text,
  conclusion: nullableText,
  html_url: optionalText,
  run_attempt: z.number().optional().catch(undefined),
});

export const workflowRunsSchema = z.object({ workflow_runs: listOf(workflowRunSchema) });

const actionJobSchema: z.ZodType<ActionJob> = z.looseObject({
  id,
  name: text,
  status: text,
  conclusion: nullableText,
  runner_id: z.number().nullish().catch(undefined),
  steps: z.array(z.unknown()).nullish().catch(undefined),
});

export const actionJobsSchema = z.object({ jobs: listOf(actionJobSchema) });

/** Annotations of one check run, where GitHub says why a job did not start. */
export const checkAnnotationsSchema = listOf(
  z.looseObject({ annotation_level: text, message: text }),
);

/**
 * A changed file. An unreadable file or path becomes `""`, which the merge gate
 * rejects as an invalid path; dropping the file would hide it from that gate.
 */
const pullRequestFileSchema: z.ZodType<PullRequestFile> = z.preprocess(
  (file) => (typeof file === "object" && file !== null ? file : {}),
  z.looseObject({
    filename: text,
    status: text,
    previous_filename: z
      .string()
      .nullish()
      .catch("")
      .transform((path) => path ?? undefined),
  }),
);

export const pullRequestFilePageSchema = pageOf(pullRequestFileSchema);

export const mergeResultSchema: z.ZodType<PullRequestMergeResult> = z.looseObject({
  merged: z.boolean().catch(false),
  sha: optionalText,
  message: optionalText,
});

/** `GET /contents/{path}`, decoded. */
export const fileContentSchema: z.ZodType<FileContent> = z
  .object({ path: text, sha: text, content: z.string(), encoding: optionalText })
  .transform(({ path, sha, content, encoding }) => ({
    path,
    content: encoding === "base64" ? Buffer.from(content, "base64").toString("utf-8") : content,
    sha,
  }));
