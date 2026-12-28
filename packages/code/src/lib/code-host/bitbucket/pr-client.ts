import { z } from "zod";

import { Utils } from "../../utils";
import { PRClient } from "../base-client";
import { cancelledPrResult } from "../shared";
import type { PRInfo, PRResult, RepositoryVisibility } from "../shared";

/** Error body Bitbucket returns for a rejected API request. */
const errorResponseSchema = z.object({
  error: z.object({ message: z.string().nullish() }).nullish(),
});

const repositorySchema = z.object({ is_private: z.boolean() });

/** The fields of a created pull request that the client reports back. */
const createdPullRequestSchema = z.object({
  id: z.number().nullish(),
  links: z.object({ html: z.object({ href: z.string() }) }),
});

/**
 * Error message from a failed request's body: "Unknown error" when the body is
 * not JSON, `undefined` when it is JSON without a message.
 */
async function errorMessageOf(response: Response): Promise<string | undefined> {
  const body: unknown = await response
    .json()
    .catch(() => ({ error: { message: "Unknown error" } }));
  const parsed = errorResponseSchema.safeParse(body);
  return parsed.success ? (parsed.data.error?.message ?? undefined) : undefined;
}

export class BitbucketPRClient extends PRClient {
  private workspace: string;

  /**
   * @param token - Bitbucket app password or access token
   * @param workspace - Bitbucket workspace slug
   * @param baseUrl - Bitbucket API base URL
   */
  constructor(token: string, workspace: string, baseUrl = "https://api.bitbucket.org/2.0") {
    super(token, baseUrl);
    this.workspace = workspace;
  }

  /** Visibility of a repository in the workspace, or `undefined` when unknown. */
  async getRepositoryVisibility(repository: string): Promise<RepositoryVisibility | undefined> {
    const response = await Utils.fetchWithRetry(
      `${this.baseUrl}/repositories/${this.workspace}/${repository}`,
      { headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" } },
    );
    if (!response.ok) return undefined;
    const body = repositorySchema.safeParse(await response.json()).data;
    if (!body) return undefined;
    return body.is_private ? "private" : "public";
  }

  /** @inheritdoc PRClient.createPullRequest */
  async createPullRequest(prInfo: PRInfo): Promise<PRResult> {
    try {
      const url = `${this.baseUrl}/repositories/${this.workspace}/${prInfo.repository}/pullrequests`;

      if (prInfo.isCancelled?.()) return cancelledPrResult();
      const response = await Utils.fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            title: prInfo.title,
            description: prInfo.body,
            source: {
              branch: {
                name: prInfo.sourceBranch,
              },
            },
            destination: {
              branch: {
                name: prInfo.targetBranch,
              },
            },
            close_source_branch: false,
          }),
        },
        { shouldRetry: () => !prInfo.isCancelled?.() },
      );

      if (!response.ok) {
        const errorMessage = await errorMessageOf(response);
        // 400/404/422 are validation errors (no commits between branches, bad
        // destination, unknown repo) that a re-run cannot fix. Bitbucket Cloud
        // documents only 400 and 401 for this request; 404 and 422 follow the
        // GitHub client. 401/403/429/5xx stay retryable: they cover expired
        // tokens and rate limits.
        const permanent = [400, 404, 422].includes(response.status);
        return {
          success: false,
          ...(permanent ? { permanent: true } : {}),
          message: `Bitbucket PR creation failed: ${errorMessage || response.statusText}`,
        };
      }

      const pullRequest = createdPullRequestSchema.parse(await response.json());
      const webUrl = pullRequest.links.html.href;
      return {
        success: true,
        url: webUrl,
        message: `Pull request created successfully: ${webUrl}`,
        ...(pullRequest.id
          ? {
              changeRequest: {
                provider: "bitbucket" as const,
                instanceUrl: "https://bitbucket.org",
                projectPath: `${this.workspace}/${prInfo.repository}`,
                number: pullRequest.id,
                webUrl,
              },
            }
          : {}),
      };
    } catch (error) {
      return {
        success: false,
        message: `Bitbucket PR creation failed: ${(error as Error).message}`,
      };
    }
  }
}
