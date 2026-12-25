/**
 * Parsers for Jira REST API responses.
 *
 * Jira fields are frequently null or missing, and Server/DC and Cloud differ,
 * so everything here is tolerant: a malformed field falls back on its own and a
 * malformed list element is skipped, never the rest of the response.
 */

import { z } from "zod";
import type { JiraIssue } from "../jira/types.ts";

const text = z.string().catch("");
const optionalText = z.string().optional().catch(undefined);
const id = z.union([z.string(), z.number().transform(String)]).catch("");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Copy of `record` without the keys whose value fails its schema. Valid values
 * (including `null`), unknown keys and key order are kept as received, because
 * issue consumers iterate `fields` and re-read the raw payload.
 */
function dropMalformed(
  record: Record<string, unknown>,
  shape: Record<string, z.ZodType>,
): Record<string, unknown> {
  const result = { ...record };
  for (const [key, schema] of Object.entries(shape)) {
    if (key in result && !schema.safeParse(result[key]).success) {
      delete result[key];
    }
  }
  return result;
}

const nullableText = z.string().nullish();
const namedValue = z.looseObject({ name: nullableText }).nullish();
const userValue = z.looseObject({ displayName: nullableText }).nullish();
const list = z.array(z.unknown()).nullish();

const issueShape = {
  key: nullableText,
  fields: z.record(z.string(), z.unknown()).nullish(),
  names: z.record(z.string(), z.unknown()).nullish(),
  renderedFields: z.record(z.string(), z.unknown()).nullish(),
};

const issueFieldsShape = {
  summary: nullableText,
  issuetype: namedValue,
  status: namedValue,
  priority: namedValue,
  assignee: userValue,
  reporter: userValue,
  created: nullableText,
  updated: nullableText,
  labels: list,
  components: list,
  fixVersions: list,
  attachment: list,
  issuelinks: list,
};

const attachmentShape = {
  filename: nullableText,
  content: nullableText,
  mimeType: nullableText,
  size: z.number().nullish(),
};

const linkTypeShape = { name: nullableText, inward: nullableText, outward: nullableText };

/**
 * Parse one issue link key by key: a malformed `type.name` or linked `key` must
 * not take its valid siblings with it. A `type` or linked `fields` of the wrong
 * shape becomes `{}`, because consumers skip links where those are absent.
 */
function parseIssueLink(value: Record<string, unknown>): Record<string, unknown> {
  const link = { ...value };
  if (link.type != null) {
    link.type = isRecord(link.type) ? dropMalformed(link.type, linkTypeShape) : {};
  }
  for (const side of ["inwardIssue", "outwardIssue"] as const) {
    const linked = link[side];
    if (isRecord(linked)) {
      const issue = dropMalformed(linked, { key: nullableText });
      if (issue.fields != null && !isRecord(issue.fields)) issue.fields = {};
      link[side] = issue;
    } else if (linked != null) {
      delete link[side];
    }
  }
  return link;
}

/** Object elements of a list, each minus its malformed known keys. */
function parseObjectElements(
  values: unknown[],
  shape: Record<string, z.ZodType>,
): Record<string, unknown>[] {
  return values.flatMap((value) => (isRecord(value) ? [dropMalformed(value, shape)] : []));
}

/** Keep list elements as received, minus a `name` that is not a string. */
function parseNamedElements(value: unknown[]): unknown[] {
  return value.map((element) =>
    isRecord(element) ? dropMalformed(element, { name: nullableText }) : element,
  );
}

function parseIssueFields(value: Record<string, unknown>): Record<string, unknown> {
  const fields = dropMalformed(value, issueFieldsShape);
  if (Array.isArray(fields.labels)) {
    fields.labels = fields.labels.filter((label) => typeof label === "string");
  }
  for (const key of ["components", "fixVersions"] as const) {
    const elements = fields[key];
    if (Array.isArray(elements)) fields[key] = parseNamedElements(elements);
  }
  if (Array.isArray(fields.attachment)) {
    fields.attachment = parseObjectElements(fields.attachment, attachmentShape);
  }
  if (Array.isArray(fields.issuelinks)) {
    fields.issuelinks = fields.issuelinks.filter(isRecord).map(parseIssueLink);
  }
  return fields;
}

/**
 * Parse an issue payload (`GET /rest/api/3/issue/{key}` or one search result).
 *
 * @returns The issue as received minus malformed known fields, or `null` when
 *   the payload is not an object
 */
export function parseJiraIssue(value: unknown): JiraIssue | null {
  if (!isRecord(value)) return null;
  const issue = dropMalformed(value, issueShape);
  if (isRecord(issue.fields)) issue.fields = parseIssueFields(issue.fields);
  if (isRecord(issue.renderedFields)) {
    issue.renderedFields = dropMalformed(issue.renderedFields, { description: nullableText });
  }
  // Every known field is now absent, null or of the right outer type. `JiraIssue`
  // still declares top-level fields non-null that Jira may omit, so consumers read
  // those with fallbacks; `JiraIssueLink` declares its own optional properties.
  return issue as unknown as JiraIssue;
}

/** Parse each element with `schema`, skipping elements it rejects. */
function parseElements<T>(values: unknown, schema: z.ZodType<T>): T[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Parse a search page. `received` carries the element count and `total` as Jira
 * sent them (`/search/jql` sends no `total`), for logging.
 */
export function parseJiraSearchResponse(value: unknown): {
  issues: JiraIssue[];
  total: number;
  received: { count: number; total: unknown };
} {
  if (!isRecord(value)) throw new Error("Unexpected Jira search response");
  const issues = Array.isArray(value.issues) ? value.issues : [];
  return {
    issues: issues.flatMap((issue) => parseJiraIssue(issue) ?? []),
    total: z.number().catch(0).parse(value.total),
    received: { count: issues.length, total: value.total },
  };
}

const commentSchema = z.looseObject({
  id,
  body: z.unknown().optional(),
  renderedBody: optionalText,
  author: z
    .looseObject({ displayName: text, accountId: optionalText })
    .catch(() => ({ displayName: "", accountId: undefined })),
  created: text,
  updated: text,
});

/** Comments of a `GET /rest/api/3/issue/{key}/comment` response. */
export function parseJiraComments(value: unknown) {
  return isRecord(value) ? parseElements(value.comments, commentSchema) : [];
}

const transitionSchema = z.object({
  id: z.union([z.string(), z.number()]),
  to: z.object({ name: z.string() }),
});

export function parseJiraTransitions(value: unknown, issueKey: string) {
  if (!isRecord(value) || !Array.isArray(value.transitions)) {
    throw new Error(`Unexpected Jira transitions response for ${issueKey}`);
  }
  return parseElements(value.transitions, transitionSchema);
}

const createdIssueSchema = z.object({ key: text, id });

export function parseJiraCreatedIssue(value: unknown) {
  return createdIssueSchema.parse(value);
}

const createdCommentSchema = z.object({ created: optionalText }).catch({ created: undefined });

/** Never throws: the comment is posted, whatever the answer looks like. */
export function parseJiraCreatedComment(value: unknown): { created?: string } {
  return createdCommentSchema.parse(value);
}

const issueDetailsSchema = z.object({
  key: text,
  fields: z.object({
    summary: text,
    // Any object or list is handed to the ADF text extractor, root `type` or not.
    description: z.union([z.string(), z.looseObject({}), z.array(z.unknown())]).catch(""),
    issuetype: z.object({ name: text }).catch({ name: "" }),
    status: z.object({ name: text }).catch({ name: "" }),
  }),
});

export function parseJiraIssueDetails(value: unknown) {
  return issueDetailsSchema.parse(value);
}

const userSchema = z
  .object({ displayName: optionalText, emailAddress: optionalText })
  .catch({ displayName: undefined, emailAddress: undefined });

/** The `GET /rest/api/3/myself` fields the client reads. */
export function parseJiraUser(value: unknown) {
  return userSchema.parse(value);
}

/** A string, or the `null` / absence Jira sent; anything else reads as absent. */
const passthroughText = z.string().nullish().catch(undefined);

const projectSchema = z.object({ id, key: text, name: text, projectTypeKey: passthroughText });

export function parseJiraProjects(value: unknown) {
  if (!isRecord(value)) throw new Error("Unexpected Jira projects response");
  return parseElements(value.values, projectSchema);
}

const issueTypeSchema = z.object({
  id,
  name: text,
  description: passthroughText,
  subtask: z.boolean().catch(false),
});

/** Issue types of a `GET /rest/api/3/project/{key}` response. */
export function parseJiraIssueTypes(value: unknown) {
  if (!isRecord(value)) throw new Error("Unexpected Jira project response");
  return parseElements(value.issueTypes, issueTypeSchema);
}

/**
 * One `GET /rest/api/3/label` page. `received` counts raw elements, so
 * pagination offsets are unaffected by skipped ones.
 */
export function parseJiraLabelPage(value: unknown) {
  if (!isRecord(value)) throw new Error("Unexpected Jira labels response");
  const values = Array.isArray(value.values) ? value.values : [];
  return {
    labels: values.filter((label): label is string => typeof label === "string"),
    received: values.length,
    isLast: Boolean(value.isLast),
  };
}

const fieldSchema = z.object({ id: z.string(), name: z.string() });

/** Named fields of a `GET /rest/api/3/field` response. */
export function parseJiraFields(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Unexpected Jira fields response");
  return parseElements(value, fieldSchema);
}

/** Ids of the editable fields in a `GET /rest/api/3/issue/{key}/editmeta` response. */
export function parseJiraEditableFieldIds(value: unknown): Set<string> {
  if (!isRecord(value)) throw new Error("Unexpected Jira editmeta response");
  return new Set(isRecord(value.fields) ? Object.keys(value.fields) : []);
}
