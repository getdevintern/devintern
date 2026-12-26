/**
 * GitHub Reviews API Client
 *
 * Handles fetching and responding to PR review comments via the GitHub API.
 */

import type { GitHubReviewComment, ProcessedReviewComment } from "../../../types/github-webhooks";
import { GitHubAppAuth } from "./app-auth";
import { Utils } from "../../utils";
import { isGitHubNotFound, apiErrorMessage } from "./github-errors";
import type {
  PullRequestInfo,
  PullRequestFile,
  PullRequestMergeResult,
  FileContent,
  CombinedStatus,
  ActionJob,
  WorkflowRunSummary,
  CreateReviewCommentOptions,
} from "./reviews-types";
import type { z } from "zod";
import {
  actionJobsSchema,
  authenticatedUserSchema,
  bodyParser,
  botUserSchema,
  collaboratorPermissionSchema,
  combinedStatusSchema,
  createdCommentUrl,
  errorDetail,
  fileContentSchema,
  issueCommentSchema,
  listOf,
  markedCommentSchema,
  mergeResultSchema,
  pageOf,
  pullRequestFilePageSchema,
  postedReviewCommentSchema,
  pullRequestInfoSchema,
  reactionSchema,
  reviewCommentSchema,
  reviewSchema,
  reviewStatePageSchema,
  workflowRunsSchema,
} from "./response-schemas";
import { selectReviewsCredential } from "./reviews-auth";
import type { ReviewsClientConfig, ReviewsCredential } from "./reviews-auth";

export { GITHUB_AUTH_MODE_ENV, resolveGitHubAuthMode } from "./reviews-auth";
export type { GitHubAuthMode, ReviewsClientConfig } from "./reviews-auth";

/**
 * Client for interacting with GitHub's PR review APIs.
 */
export class GitHubReviewsClient {
  private baseUrl = "https://api.github.com";
  private token?: string;
  private oauth?: ReviewsCredential["oauth"];
  private appAuth?: GitHubAppAuth;
  private maxRetries?: number;

  /**
   * Create a GitHub reviews API client.
   *
   * @param config - Optional PAT or GitHub App auth (falls back to `GITHUB_TOKEN`,
   *   then the stored OAuth connection)
   */
  constructor(config: ReviewsClientConfig = {}) {
    const { token, oauth, appAuth } = selectReviewsCredential(config);
    this.token = token;
    this.oauth = oauth;
    this.appAuth = appAuth;
    this.maxRetries = config.maxRetries;
  }

  /**
   * Resolve a bearer token for API requests to a repository.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @returns GitHub API bearer token
   * @throws When no auth is configured
   */
  async getToken(owner: string, repo: string): Promise<string> {
    if (this.token) {
      return this.token;
    }

    if (this.oauth) {
      return await this.oauth.getToken();
    }

    if (this.appAuth) {
      return await this.appAuth.getTokenForRepository(owner, repo);
    }

    throw new Error(
      "No GitHub authentication configured. Set GITHUB_TOKEN or configure GitHub App.",
    );
  }

  /** `fetchWithRetry`, reporting a rejected token to the stored connection. */
  private async authorizedFetch(token: string, url: string, init: RequestInit): Promise<Response> {
    const response = await Utils.fetchWithRetry(url, init, { maxRetries: this.maxRetries });
    if (response.status === 401) await this.oauth?.reportRejected(token);
    return response;
  }

  /**
   * Determine the bot username for the current auth mode.
   *
   * @param owner - Repository owner (unused for App auth)
   * @param repo - Repository name (unused for App auth)
   * @returns Bot login (e.g. `my-app[bot]`), or `null` for PAT/non-bot users
   */
  async getBotUsername(_owner: string, _repo: string): Promise<string | null> {
    try {
      // For GitHub App auth, get the app info directly
      if (this.appAuth) {
        const appInfo = await this.appAuth.getAppInfo();
        return `${appInfo.slug}[bot]`;
      }

      // For personal access tokens, try /user endpoint
      if (this.token) {
        const response = await Utils.fetchWithRetry(`${this.baseUrl}/user`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: "application/vnd.github.v3+json",
            "User-Agent": "devintern",
          },
        });

        if (!response.ok) {
          return null;
        }

        // Only return if it's a Bot type
        const bot = botUserSchema.safeParse(await response.json());
        if (bot.success) {
          return bot.data.login;
        }
      }

      return null;
    } catch {
      // Failed to determine bot username, return null
      return null;
    }
  }

  /**
   * Make an authenticated GitHub REST request with retry on transient failures.
   *
   * @param method - HTTP method
   * @param path - API path including leading slash
   * @param owner - Repository owner (for token resolution)
   * @param repo - Repository name
   * @param body - Optional JSON request body
   * @returns The JSON response body, for the caller to parse
   * @throws When the API returns a non-OK status
   */
  private async apiRequest(
    method: string,
    path: string,
    owner: string,
    repo: string,
    body?: unknown,
  ): Promise<unknown> {
    const token = await this.getToken(owner, repo);
    const url = `${this.baseUrl}${path}`;

    const response = await this.authorizedFetch(token, url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json",
        "Content-Type": "application/json",
        "User-Agent": "devintern",
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      throw new Error(apiErrorMessage(response.status, await errorDetail(response)));
    }

    const json: unknown = await response.json();
    return json;
  }

  /**
   * Conditional GET with a stored ETag.
   *
   * `T` is not validated here: callers outside this folder name their own
   * payload type. Callers in this folder ask for `unknown` and parse the data.
   *
   * A `304 Not Modified` response does not count against the GitHub rate
   * limit, which is what makes polling many PRs on a short interval cheap.
   *
   * @param path - API path (starting with `/repos/...`)
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param etag - ETag from the previous response, if any
   * @returns `notModified: true` on 304; otherwise the parsed body and new ETag
   */
  async conditionalGet<T = unknown>(
    path: string,
    owner: string,
    repo: string,
    etag?: string,
    signal?: AbortSignal,
  ): Promise<{ data: T | null; etag?: string; notModified: boolean }> {
    const token = await this.getToken(owner, repo);
    const url = `${this.baseUrl}${path}`;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "devintern",
    };
    if (etag) {
      headers["If-None-Match"] = etag;
    }

    const response = await this.authorizedFetch(token, url, { method: "GET", headers, signal });

    if (response.status === 304) {
      return { data: null, etag, notModified: true };
    }

    if (!response.ok) {
      throw new Error(apiErrorMessage(response.status, await errorDetail(response)));
    }

    return {
      data: (await response.json()) as T,
      etag: response.headers.get("etag") ?? undefined,
      notModified: false,
    };
  }

  /**
   * Fetch pull request metadata.
   *
   * The raw PR API payload is passed through unfiltered (cast, not remapped),
   * so fields like `mergeable_state` and `mergeable` reach callers as-is.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   */
  async getPullRequest(owner: string, repo: string, prNumber: number): Promise<PullRequestInfo> {
    const path = `/repos/${owner}/${repo}/pulls/${prNumber}`;
    return bodyParser(pullRequestInfoSchema, path)(await this.apiRequest("GET", path, owner, repo));
  }

  /**
   * Fetch a user's permission level on a repository.
   *
   * Used to gate mention-triggered automation: only users who can push
   * (write/maintain/admin) may direct the agent.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param username - GitHub login to check
   * @returns `admin`, `write`, `read`, or `none`; `role_name` carries
   *          fine-grained roles like `maintain`/`triage` when present
   */
  async getCollaboratorPermission(
    owner: string,
    repo: string,
    username: string,
  ): Promise<{ permission: string; roleName?: string }> {
    const path = `/repos/${owner}/${repo}/collaborators/${username}/permission`;
    const response = bodyParser(
      collaboratorPermissionSchema,
      path,
    )(await this.apiRequest("GET", path, owner, repo));
    return { permission: response.permission, roleName: response.role_name };
  }

  /**
   * Check push access (write/maintain/admin), propagating API failures.
   *
   * Unlike {@link userHasPushAccess}, a transient API error (5xx, rate limit)
   * is not reported as a denial (a 404 is), so callers can retry.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param username - GitHub login to check
   * @returns Whether the user has write/maintain/admin permission
   */
  async userHasPushAccessOrThrow(owner: string, repo: string, username: string): Promise<boolean> {
    try {
      const { permission: p, roleName: r } = await this.getCollaboratorPermission(
        owner,
        repo,
        username,
      );
      return ["admin", "write"].includes(p) || ["admin", "write", "maintain"].includes(r ?? "");
    } catch (error) {
      if (isGitHubNotFound(error)) return false; // deleted/ghost account: a definite denial
      throw error;
    }
  }

  /**
   * Check whether a user can push to the repository (write/maintain/admin).
   * Fails closed: an API error is reported as no push access.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param username - GitHub login to check
   */
  async userHasPushAccess(owner: string, repo: string, username: string): Promise<boolean> {
    try {
      return await this.userHasPushAccessOrThrow(owner, repo, username);
    } catch {
      return false;
    }
  }

  /**
   * Fetch all inline review comments on a pull request (paginated).
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   */
  async getPullRequestReviewComments(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<GitHubReviewComment[]> {
    // GitHub paginates results, so we need to fetch all pages
    const comments: GitHubReviewComment[] = [];
    let page = 1;
    const perPage = 100;

    while (true) {
      const path = `/repos/${owner}/${repo}/pulls/${prNumber}/comments?per_page=${perPage}&page=${page}`;
      const pageComments = bodyParser(
        pageOf(reviewCommentSchema),
        path,
      )(await this.apiRequest("GET", path, owner, repo));

      comments.push(...pageComments.items);

      if (pageComments.size < perPage) {
        break;
      }

      page++;
    }

    return comments;
  }

  /**
   * Fetch all submitted reviews on a pull request, oldest first (paginated).
   * Every thread reply adds a review, so the newest one can be on a late page.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   */
  async getReviews(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<
    Array<{
      id: number;
      state: string;
      body: string | null;
      user: { login: string };
      submitted_at: string;
    }>
  > {
    const reviews: Array<z.infer<typeof reviewSchema>> = [];
    for (let page = 1; ; page++) {
      const path = `/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`;
      const batch = bodyParser(
        pageOf(reviewSchema),
        path,
      )(await this.apiRequest("GET", path, owner, repo));
      reviews.push(...batch.items);
      if (batch.size < 100) return reviews;
    }
  }

  /**
   * Fetch review comments belonging to a specific review submission.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   * @param reviewId - Review submission ID
   */
  async getReviewComments(
    owner: string,
    repo: string,
    prNumber: number,
    reviewId: number,
  ): Promise<GitHubReviewComment[]> {
    // Get all PR comments and filter by review ID
    const allComments = await this.getPullRequestReviewComments(owner, repo, prNumber);
    return allComments.filter((c) => c.pull_request_review_id === reviewId);
  }

  /**
   * Post a threaded reply to an existing review comment.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   * @param commentId - Parent review comment ID
   * @param body - Reply markdown body
   */
  async replyToComment(
    owner: string,
    repo: string,
    prNumber: number,
    commentId: number,
    body: string,
  ): Promise<GitHubReviewComment> {
    const path = `/repos/${owner}/${repo}/pulls/${prNumber}/comments/${commentId}/replies`;
    return bodyParser(
      postedReviewCommentSchema,
      path,
    )(await this.apiRequest("POST", path, owner, repo, { body }));
  }

  /**
   * Create a new inline review comment on a diff line.
   *
   * @param options - Comment target and content
   */
  async createReviewComment(options: CreateReviewCommentOptions): Promise<GitHubReviewComment> {
    const { owner, repo, prNumber, body, commitId, path, line, side = "RIGHT" } = options;
    const apiPath = `/repos/${owner}/${repo}/pulls/${prNumber}/comments`;
    return bodyParser(
      postedReviewCommentSchema,
      apiPath,
    )(
      await this.apiRequest("POST", apiPath, owner, repo, {
        body,
        commit_id: commitId,
        path,
        line,
        side,
      }),
    );
  }

  /**
   * Post a general issue comment on the pull request conversation tab.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   * @param body - Comment markdown body
   */
  async postPullRequestComment(
    owner: string,
    repo: string,
    prNumber: number,
    body: string,
  ): Promise<void> {
    await this.createPullRequestComment(owner, repo, prNumber, body);
  }

  /** {@link postPullRequestComment}, returning the comment's web URL when known. */
  async createPullRequestComment(owner: string, repo: string, prNumber: number, body: string) {
    const path = `/repos/${owner}/${repo}/issues/${prNumber}/comments`;
    return createdCommentUrl(await this.apiRequest("POST", path, owner, repo, { body }));
  }

  /**
   * Login that comments made with this client's credential are authored by:
   * `<app-slug>[bot]` for GitHub App auth, otherwise the token's user.
   */
  async getCommentAuthorLogin(owner: string, repo: string): Promise<string> {
    if (!this.token && this.appAuth) {
      return `${(await this.appAuth.getAppInfo()).slug}[bot]`;
    }
    const user = bodyParser(
      authenticatedUserSchema,
      "/user",
    )(await this.apiRequest("GET", "/user", owner, repo));
    return user.login;
  }

  /**
   * Create or edit this credential's comment that starts with `marker`. Only
   * comments authored by this credential are ever edited, so a human
   * comment copying the marker is never overwritten.
   */
  async upsertMarkedIssueComment(
    owner: string,
    repo: string,
    prNumber: number,
    marker: string,
    body: string,
  ): Promise<void> {
    const login = (await this.getCommentAuthorLogin(owner, repo)).toLowerCase();
    let existingId: number | undefined;
    for (let page = 1; page <= 30 && existingId === undefined; page++) {
      const path = `/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`;
      const batch = bodyParser(
        pageOf(markedCommentSchema),
        path,
      )(await this.apiRequest("GET", path, owner, repo));
      existingId = batch.items.find(
        (comment) =>
          comment.user?.login.toLowerCase() === login && comment.body?.startsWith(marker),
      )?.id;
      if (batch.size < 100) break;
    }
    if (existingId !== undefined) {
      await this.apiRequest(
        "PATCH",
        `/repos/${owner}/${repo}/issues/comments/${existingId}`,
        owner,
        repo,
        { body },
      );
      return;
    }
    await this.postPullRequestComment(owner, repo, prNumber, body);
  }

  /**
   * Fetch conversation-tab issue comments on a pull request.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   */
  async getIssueComments(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<
    Array<{
      id: number;
      body: string;
      user: { login: string } | null;
      created_at: string;
      updated_at: string;
    }>
  > {
    const path = `/repos/${owner}/${repo}/issues/${prNumber}/comments`;
    return bodyParser(
      listOf(issueCommentSchema),
      path,
    )(await this.apiRequest("GET", path, owner, repo));
  }

  /**
   * Add a reaction to a pull request review comment.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param commentId - Review comment ID
   * @param reaction - Reaction name (e.g. `hooray`, `+1`)
   */
  async addReactionToComment(
    owner: string,
    repo: string,
    commentId: number,
    reaction: string,
  ): Promise<void> {
    await this.apiRequest(
      "POST",
      `/repos/${owner}/${repo}/pulls/comments/${commentId}/reactions`,
      owner,
      repo,
      { content: reaction },
    );
  }

  /**
   * List reactions on a pull request review comment.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param commentId - Review comment ID
   */
  async getCommentReactions(
    owner: string,
    repo: string,
    commentId: number,
  ): Promise<Array<{ content: string; user: { login: string } }>> {
    const path = `/repos/${owner}/${repo}/pulls/comments/${commentId}/reactions`;
    return bodyParser(
      listOf(reactionSchema),
      path,
    )(await this.apiRequest("GET", path, owner, repo));
  }

  /**
   * Add a reaction to an issue (conversation) comment.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param commentId - Issue comment ID
   * @param reaction - Reaction name (e.g. `hooray`)
   */
  async addReactionToIssueComment(
    owner: string,
    repo: string,
    commentId: number,
    reaction: string,
  ): Promise<void> {
    await this.apiRequest(
      "POST",
      `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`,
      owner,
      repo,
      { content: reaction },
    );
  }

  /**
   * List reactions on an issue (conversation) comment.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param commentId - Issue comment ID
   */
  async getIssueCommentReactions(
    owner: string,
    repo: string,
    commentId: number,
  ): Promise<Array<{ content: string; user: { login: string } }>> {
    const path = `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`;
    return bodyParser(
      listOf(reactionSchema),
      path,
    )(await this.apiRequest("GET", path, owner, repo));
  }

  /**
   * Request re-review from one or more GitHub users.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   * @param reviewers - GitHub usernames to request review from
   */
  async requestReReview(
    owner: string,
    repo: string,
    prNumber: number,
    reviewers: string[],
  ): Promise<void> {
    await this.apiRequest(
      "POST",
      `/repos/${owner}/${repo}/pulls/${prNumber}/requested_reviewers`,
      owner,
      repo,
      { reviewers },
    );
  }

  /** Fetch classic commit statuses for a commit, conditionally by ETag. */
  async getCombinedStatus(
    owner: string,
    repo: string,
    sha: string,
    etag?: string,
  ): Promise<{ data: CombinedStatus | null; etag?: string; notModified: boolean }> {
    const path = `/repos/${owner}/${repo}/commits/${sha}/status`;
    const result = await this.conditionalGet<unknown>(path, owner, repo, etag);
    return {
      ...result,
      data: result.data === null ? null : bodyParser(combinedStatusSchema, path)(result.data),
    };
  }

  /** List workflow runs for a specific head SHA. */
  async getWorkflowRunsForSha(
    owner: string,
    repo: string,
    sha: string,
  ): Promise<WorkflowRunSummary[]> {
    const path = `/repos/${owner}/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`;
    const data = bodyParser(
      workflowRunsSchema,
      path,
    )(await this.apiRequest("GET", path, owner, repo));
    return data.workflow_runs;
  }

  /** List the jobs in one Actions workflow run. */
  async getWorkflowRunJobs(owner: string, repo: string, runId: number): Promise<ActionJob[]> {
    const path = `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`;
    const data = bodyParser(
      actionJobsSchema,
      path,
    )(await this.apiRequest("GET", path, owner, repo));
    return data.jobs;
  }

  /** Download a workflow job's plain-text log using its job ID. */
  async getJobLogs(owner: string, repo: string, jobId: number): Promise<string | null> {
    const token = await this.getToken(owner, repo).catch(() => null);
    if (!token) return null;
    const response = await this.authorizedFetch(
      token,
      `${this.baseUrl}/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`,
      {
        method: "GET",
        redirect: "follow",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "devintern",
        },
      },
    );
    return response.ok ? response.text() : null;
  }

  /**
   * List every changed file of a pull request (paginated; GitHub stops at
   * 3000 files, so callers compare the count with `changed_files`).
   */
  async listPullRequestFiles(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<PullRequestFile[]> {
    const files: PullRequestFile[] = [];
    for (let page = 1; page <= 30; page++) {
      const path = `/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`;
      const batch = bodyParser(
        pullRequestFilePageSchema,
        path,
      )(await this.apiRequest("GET", path, owner, repo));
      files.push(...batch.items);
      if (batch.size < 100) break;
    }
    return files;
  }

  /** List every submitted review on a pull request (paginated). */
  async listPullRequestReviews(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<Array<{ state: string; user: { login: string } | null }>> {
    const reviews: Array<{ state: string; user: { login: string } | null }> = [];
    for (let page = 1; page <= 10; page++) {
      const path = `/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`;
      const batch = bodyParser(
        reviewStatePageSchema,
        path,
      )(await this.apiRequest("GET", path, owner, repo));
      reviews.push(...batch);
      if (batch.length < 100) break;
    }
    return reviews;
  }

  /** Add labels to an issue or PR; GitHub creates labels that don't exist yet. */
  async addIssueLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: string[],
  ): Promise<void> {
    await this.apiRequest(
      "POST",
      `/repos/${owner}/${repo}/issues/${issueNumber}/labels`,
      owner,
      repo,
      { labels },
    );
  }

  /** Remove a label from an issue or PR; a label that isn't there (404) is not an error. */
  async removeIssueLabel(
    owner: string,
    repo: string,
    issueNumber: number,
    label: string,
  ): Promise<void> {
    try {
      await this.apiRequest(
        "DELETE",
        `/repos/${owner}/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
        owner,
        repo,
      );
    } catch (error) {
      if (!isGitHubNotFound(error)) throw error;
    }
  }

  /**
   * Merge a pull request, pinned to the head SHA that was evaluated: GitHub
   * rejects the merge (409) when the head moved since, so commits pushed
   * after the safety check can never ride along.
   */
  async mergePullRequest(
    owner: string,
    repo: string,
    prNumber: number,
    options: { sha: string; method: "merge" | "squash" | "rebase" },
  ): Promise<PullRequestMergeResult> {
    const path = `/repos/${owner}/${repo}/pulls/${prNumber}/merge`;
    return bodyParser(
      mergeResultSchema,
      path,
    )(
      await this.apiRequest("PUT", path, owner, repo, {
        sha: options.sha,
        merge_method: options.method,
      }),
    );
  }

  /**
   * Change a pull request's base (target) branch.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   * @param base - New base branch name
   */
  async updatePullRequestBase(
    owner: string,
    repo: string,
    prNumber: number,
    base: string,
  ): Promise<void> {
    const path = `/repos/${owner}/${repo}/pulls/${prNumber}`;
    await this.apiRequest("PATCH", path, owner, repo, { base });
  }

  /**
   * Fetch the unified diff for a pull request.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   * @returns Raw diff text
   * @throws When the diff request fails
   */
  async getPullRequestDiff(owner: string, repo: string, prNumber: number): Promise<string> {
    const token = await this.getToken(owner, repo);
    const url = `${this.baseUrl}/repos/${owner}/${repo}/pulls/${prNumber}`;

    const response = await this.authorizedFetch(token, url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3.diff",
        "User-Agent": "devintern",
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to get PR diff: ${response.statusText}`);
    }

    return response.text();
  }

  /**
   * Fetch file contents at a specific git ref.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param path - File path in the repository
   * @param ref - Branch, tag, or commit SHA
   * @returns Decoded file content, or `null` when the file is missing
   */
  async getFileContent(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<FileContent | null> {
    try {
      // GitHub returns base64-encoded content; the schema decodes it.
      const apiPath = `/repos/${owner}/${repo}/contents/${path}?ref=${ref}`;
      return bodyParser(
        fileContentSchema,
        apiPath,
      )(await this.apiRequest("GET", apiPath, owner, repo));
    } catch {
      // File might not exist in this ref
      return null;
    }
  }

  /**
   * Map raw GitHub review comments to the internal processed shape.
   *
   * @param comments - Raw API review comments
   */
  processComments(comments: GitHubReviewComment[]): ProcessedReviewComment[] {
    return comments.map((comment) => ({
      id: comment.id,
      path: comment.path,
      line: comment.line ?? comment.original_line,
      side: comment.side,
      diffHunk: comment.diff_hunk,
      body: comment.body,
      reviewer: comment.user.login,
      isReply: comment.in_reply_to_id !== undefined,
    }));
  }

  /**
   * Return review comments not yet replied to by the PR author.
   *
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   * @param prAuthor - Login of the pull request author
   */
  async getUnaddressedComments(
    owner: string,
    repo: string,
    prNumber: number,
    prAuthor: string,
  ): Promise<ProcessedReviewComment[]> {
    const allComments = await this.getPullRequestReviewComments(owner, repo, prNumber);

    // Build a set of comment IDs that have been addressed
    // (i.e., the PR author has replied to them)
    const addressedCommentIds = new Set<number>();

    for (const comment of allComments) {
      if (comment.user.login === prAuthor && comment.in_reply_to_id !== undefined) {
        addressedCommentIds.add(comment.in_reply_to_id);
      }
    }

    // Filter to unaddressed comments from reviewers (not the PR author)
    const unaddressed = allComments.filter(
      (comment) =>
        comment.user.login !== prAuthor &&
        !addressedCommentIds.has(comment.id) &&
        !comment.in_reply_to_id, // Don't include reply chains
    );

    return this.processComments(unaddressed);
  }
}
