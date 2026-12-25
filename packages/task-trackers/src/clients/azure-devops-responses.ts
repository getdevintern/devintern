/**
 * Parsers for Azure DevOps REST API responses.
 *
 * Tolerant by design: a malformed field falls back on its own and a malformed
 * list element is skipped, never the rest of the response.
 */

import { z } from "zod";

const text = z.string().catch("");
const optionalText = z.string().optional().catch(undefined);
const fieldMap = z.record(z.string(), z.unknown());

/** An array whose elements are parsed one by one; non-arrays read as empty. */
function listOf<T>(schema: z.ZodType<T>) {
  return z
    .array(z.unknown())
    .catch([])
    .transform((values) =>
      values.flatMap((value) => {
        const parsed = schema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      }),
    );
}

const workItemIdSchema = z.object({ id: z.number() });

/**
 * Id of a created or fetched work item.
 *
 * @throws When the response has no numeric id
 */
export function parseWorkItemId(value: unknown): number {
  const parsed = workItemIdSchema.safeParse(value);
  if (!parsed.success) throw new Error("Azure DevOps API returned a work item without an id");
  return parsed.data.id;
}

const resourceIdSchema = z.object({ id: optionalText });

/** Id of a project or Service Hook subscription, when the response has one. */
export function parseResourceId(value: unknown): string | undefined {
  return resourceIdSchema.parse(value).id;
}

const projectsSchema = z.object({ value: listOf(z.object({ id: text, name: text })) });

export function parseProjects(value: unknown) {
  return projectsSchema.parse(value).value;
}

const workItemTypesSchema = z.object({
  value: listOf(z.object({ name: text, description: z.string().nullish().catch(undefined) })),
});

export function parseWorkItemTypes(value: unknown) {
  return workItemTypesSchema.parse(value).value;
}

const relationSchema = z.looseObject({
  rel: text,
  url: text,
  attributes: fieldMap.optional().catch(undefined),
});

const workItemDetailSchema = z.object({
  id: z.number(),
  fields: fieldMap.catch(() => ({})),
  relations: listOf(relationSchema),
});

/**
 * A work item with its fields and relations (`$expand=all`).
 *
 * @throws When the response has no numeric id
 */
export function parseWorkItemDetail(value: unknown) {
  const id = parseWorkItemId(value);
  return { ...workItemDetailSchema.parse(value), id };
}

const relationsSchema = z.object({ relations: listOf(relationSchema) });

/** Relations of a work item fetched with `$expand=relations`. */
export function parseWorkItemRelations(value: unknown) {
  return relationsSchema.parse(value).relations;
}

const workItemBatchSchema = z.object({
  value: listOf(z.object({ id: z.number(), fields: fieldMap.catch(() => ({})) })),
});

/**
 * Work items of a batch `GET _apis/wit/workitems?ids=…`. Entries without a
 * numeric id (including the `null` that `errorPolicy=omit` returns) are skipped.
 */
export function parseWorkItemBatch(value: unknown) {
  return workItemBatchSchema.parse(value).value;
}

const statesSchema = z.object({
  value: listOf(z.object({ name: z.string(), category: z.string() })),
});

/** States of a work item type that carry both a name and a category. */
export function parseWorkItemTypeStates(value: unknown) {
  return statesSchema.parse(value).value;
}

const repositorySchema = z.object({
  id: optionalText,
  project: z.object({ id: optionalText }).optional().catch(undefined),
});

export function parseRepository(value: unknown) {
  return repositorySchema.parse(value);
}

const commentSchema = z.looseObject({
  id: z.number().catch(0),
  text,
  createdBy: z.looseObject({ displayName: optionalText }).optional().catch(undefined),
  createdDate: text,
  modifiedDate: optionalText,
});

const commentsSchema = z.object({ comments: listOf(commentSchema) });

export function parseComments(value: unknown) {
  return commentsSchema.parse(value).comments;
}

const createdCommentSchema = z.object({ id: z.number().catch(0), createdDate: optionalText });

export function parseCreatedComment(value: unknown) {
  return createdCommentSchema.parse(value);
}

const tagsSchema = z.object({
  value: listOf(z.object({ id: optionalText, name: optionalText })),
});

export function parseTags(value: unknown) {
  return tagsSchema.parse(value).value;
}

const wiqlSchema = z.object({ workItems: listOf(z.object({ id: z.number() })) });

/** Ids matched by a WIQL query. */
export function parseWiqlIds(value: unknown): number[] {
  return wiqlSchema.parse(value).workItems.map((item) => item.id);
}

const uploadedAttachmentSchema = z.object({ url: optionalText });

export function parseUploadedAttachmentUrl(value: unknown): string | undefined {
  return uploadedAttachmentSchema.parse(value).url;
}
