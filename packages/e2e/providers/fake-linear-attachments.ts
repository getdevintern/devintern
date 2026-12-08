/** Issue attachments of the fake Linear server (`fake-linear.ts`). */

export interface FakeLinearAttachment {
  id: string;
  title: string;
  url: string;
}

interface AttachableIssue {
  updatedAt: string;
  attachments: FakeLinearAttachment[];
}

/**
 * `AttachmentCreate`: one attachment per URL on an issue, as Linear keeps
 * them. Stamps `updatedAt`, so a test sees a worker that would re-run its own
 * write.
 *
 * @returns Why the request is invalid, or `undefined` once applied
 */
export function applyAttachmentCreate(
  input: unknown,
  findIssue: (id: string) => AttachableIssue | undefined,
  timestamp: () => string,
): string | undefined {
  const { issueId, title, url } = (input ?? {}) as Record<string, unknown>;
  if (typeof issueId !== "string" || typeof title !== "string" || typeof url !== "string") {
    return "AttachmentCreate requires string `issueId`, `title`, and `url`";
  }
  const issue = findIssue(issueId);
  if (!issue) return `AttachmentCreate: unknown issue id "${issueId}"`;
  const existing = issue.attachments.find((attachment) => attachment.url === url);
  if (existing) existing.title = title;
  else issue.attachments.push({ id: `attachment-${issue.attachments.length + 1}`, title, url });
  issue.updatedAt = timestamp();
  return undefined;
}
