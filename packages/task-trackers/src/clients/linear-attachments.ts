/**
 * Linear issue attachment GraphQL, used by `LinearClient`.
 *
 * https://linear.app/developers/attachments
 */

type LinearRequest = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;

const GITHUB_PR_URL_REGEX = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;

/** Create an attachment, or update the one the issue already has for `url`. */
export async function createLinearAttachment(
  request: LinearRequest,
  input: { issueId: string; title: string; url: string },
): Promise<void> {
  const data = await request<{ attachmentCreate: { success: boolean } }>(
    `mutation AttachmentCreate($input: AttachmentCreateInput!) {
      attachmentCreate(input: $input) { success }
    }`,
    { input },
  );
  if (!data.attachmentCreate.success) {
    throw new Error("Linear attachmentCreate mutation failed");
  }
}

/**
 * Attach a pull or merge request to an issue. Linear keeps one attachment per
 * URL on an issue, so calling this again does not add a duplicate.
 *
 * github.com pull requests use `attachmentLinkGitHubPR`, which adds PR details
 * when the workspace has Linear's GitHub integration. Other URLs, and a refused
 * GitHub link, become a plain URL attachment.
 */
export async function attachLinearPullRequest(
  request: LinearRequest,
  input: { issueId: string; title: string; url: string },
): Promise<void> {
  if (GITHUB_PR_URL_REGEX.test(input.url)) {
    try {
      const data = await request<{ attachmentLinkGitHubPR: { success: boolean } }>(
        `mutation AttachmentLinkGitHubPR($issueId: String!, $url: String!, $title: String) {
          attachmentLinkGitHubPR(issueId: $issueId, url: $url, title: $title) { success }
        }`,
        input,
      );
      if (data.attachmentLinkGitHubPR.success) return;
    } catch {
      // Fall through to the plain attachment, which reports its own error.
    }
  }
  await createLinearAttachment(request, input);
}
