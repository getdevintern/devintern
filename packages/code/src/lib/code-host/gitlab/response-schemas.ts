/**
 * Schemas for GitLab REST v4 responses, parsed where the JSON enters the process.
 *
 * Only fields that callers cannot work without are required. The others fall
 * back per field, so one null or mistyped value does not discard the rest of a
 * payload. Fallbacks for permission and identity checks deny access.
 */

import { z } from "zod";

const text = z.string().catch("");
const optionalText = z.string().optional().catch(undefined);
const nullishText = z.string().nullish().catch(undefined);
const id = z.number().catch(0);
const optionalFlag = z.boolean().optional().catch(undefined);

/** A parser for one response body; throws when the body is unusable. */
export type BodyParser<T> = (body: unknown) => T;

/** Parse a body with `schema`, naming the request in the error when it is unusable. */
export function bodyParser<T>(schema: z.ZodType<T>, what: string): BodyParser<T> {
  return (body) => {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error(`GitLab returned an unexpected response for ${what}`);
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
 * One page of a list. `size` counts malformed elements too, for callers that
 * stop paginating on a short page.
 */
export function pageOf<T>(element: z.ZodType<T>): z.ZodType<{ items: T[]; size: number }> {
  const items = listOf(element);
  return z.array(z.unknown()).transform((raw) => ({ items: items.parse(raw), size: raw.length }));
}

/** For calls whose response body is read (it must be JSON) but not used. */
export const ignoreBody: BodyParser<void> = () => undefined;

const errorBodySchema = z.object({
  message: z.unknown().optional(),
  error: z.unknown().optional(),
});

/** GitLab's error detail from a failure body, or `undefined` when it has none. */
export function errorDetailOf(body: unknown): string | undefined {
  const parsed = errorBodySchema.safeParse(body).data;
  const detail = parsed?.message ?? parsed?.error;
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object") return JSON.stringify(detail);
  return undefined;
}

/** `GET /version`. */
export const versionSchema = z.object({ version: optionalText });

/** An access grant; an unreadable level grants nothing. */
const accessSchema = z
  .looseObject({ access_level: z.number().catch(0) })
  .nullish()
  .catch(undefined);

const permissionsSchema = z
  .looseObject({ project_access: accessSchema, group_access: accessSchema })
  .optional()
  .catch(undefined);

/** A project as the review client and hook administration read it. */
export const projectAccessSchema = z.looseObject({
  id: z.number(),
  path_with_namespace: text,
  permissions: permissionsSchema,
});

/** A project as the merge-request creator reads it. */
export const projectSchema = z.looseObject({
  id: z.number(),
  path_with_namespace: text,
  default_branch: z.string().nullable().catch(null),
  visibility: optionalText,
  web_url: text,
});

export type GitLabProject = z.infer<typeof projectSchema>;

/** A project as the upload adapter reads it. */
export const uploadProjectSchema = z.object({
  id: z.number(),
  path_with_namespace: text,
  visibility: z.enum(["public", "internal", "private"]).optional().catch(undefined),
  /** "Require authentication to view media files" (GitLab 16.x+; absent on older versions). */
  enforce_auth_checks_on_uploads: optionalFlag,
});

export type GitLabUploadProject = z.infer<typeof uploadProjectSchema>;

export const uploadSchema = z.object({
  id: z.number().optional().catch(undefined),
  url: optionalText,
  full_path: optionalText,
});

export type GitLabUploadResponse = z.infer<typeof uploadSchema>;

export const userSchema = z.looseObject({
  id: z.number(),
  username: text,
  state: optionalText,
  bot: optionalFlag,
  user_type: optionalText,
});

export type GitLabUser = z.infer<typeof userSchema>;

/** A merge request as the review client reads it. */
export const mergeRequestSchema = z.looseObject({
  iid: id,
  title: text,
  description: nullishText,
  state: text,
  sha: text,
  source_branch: text,
  target_branch: text,
  merged_at: nullishText,
  // Unreadable project ids never equal a real one, so such an MR is treated as a fork.
  source_project_id: z.number().nullable().catch(null),
  target_project_id: z.number().catch(-1),
  web_url: text,
  reviewers: listOf(userSchema).optional().catch(undefined),
  detailed_merge_status: optionalText,
  diff_refs: z
    .looseObject({ base_sha: optionalText, head_sha: optionalText })
    .nullish()
    .catch(undefined),
});

export type GitLabMergeRequest = z.infer<typeof mergeRequestSchema>;

/** A merge request as the merge-request creator reads it. */
export const createdMergeRequestSchema = z.looseObject({
  // No numeric fallback: the iid is reported and used in label and note paths.
  iid: z.number().optional().catch(undefined),
  web_url: z.string().nullish().catch(undefined),
  source_branch: text,
  target_branch: text,
  source_project_id: z.number().catch(-1),
  target_project_id: z.number().catch(-1),
  labels: listOf(z.string()).optional().catch(undefined),
});

export type GitLabCreatedMergeRequest = z.infer<typeof createdMergeRequestSchema>;

const noteSchema = z.looseObject({
  id: z.number(),
  body: text,
  author: userSchema,
  created_at: text,
  system: z.boolean().catch(false),
  resolvable: z.boolean().catch(false),
  resolved: optionalFlag,
  position: z
    .looseObject({
      old_path: optionalText,
      new_path: optionalText,
      old_line: z.number().nullish().catch(undefined),
      new_line: z.number().nullish().catch(undefined),
    })
    .nullish()
    .catch(undefined),
});

export type GitLabNote = z.infer<typeof noteSchema>;

export const discussionSchema = z.looseObject({
  id: z.string(),
  individual_note: z.boolean().catch(false),
  notes: listOf(noteSchema).catch([]),
});

export const branchSchema = z.looseObject({ name: text, can_push: optionalFlag });

// CI entries keep their status even when another field is unreadable: dropping
// a failed job would let the snapshot read as green. An unreadable entry keeps
// its slot with empty fields so its empty status still blocks a success.
const keepEntry = (entry: unknown): unknown =>
  typeof entry === "object" && entry !== null && !Array.isArray(entry) ? entry : {};

export const pipelineSchema = z.preprocess(
  keepEntry,
  z.looseObject({ id, status: text, web_url: optionalText }),
);

export const jobSchema = z.preprocess(
  keepEntry,
  z.looseObject({
    id,
    name: text,
    status: text,
    allow_failure: optionalFlag,
    web_url: optionalText,
  }),
);

export const commitStatusSchema = z.preprocess(
  keepEntry,
  z.looseObject({
    id,
    name: optionalText,
    status: text,
    allow_failure: optionalFlag,
    target_url: nullishText,
  }),
);

/** A project member; an unreadable access level reads as not a member. */
export const memberSchema = z.object({ access_level: z.number().nullable().catch(null) });

export const labelSchema = z.object({ name: z.string() });

/** A note as the artifact-note upsert reads it. */
export const artifactNoteSchema = z.object({
  id: z.number(),
  body: text,
  system: optionalFlag,
  author: z.object({ id: z.number() }).optional().catch(undefined),
});

export const publishedNoteSchema = z.object({ id: z.number().optional().catch(undefined) });

export const artifactAuthorSchema = z.object({ id: z.number() });

export const projectHookSchema = z.looseObject({
  id: z.number(),
  url: text,
  name: optionalText,
});
