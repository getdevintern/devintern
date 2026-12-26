/**
 * GitHub REST API client for Issues
 *
 * API docs:
 * - Create issue: https://docs.github.com/en/rest/issues/issues#create-an-issue
 * - Get issue: https://docs.github.com/en/rest/issues/issues#get-an-issue
 * - Update issue: https://docs.github.com/en/rest/issues/issues#update-an-issue
 * - List repositories: https://docs.github.com/en/rest/repos/repos#list-repositories-for-the-authenticated-user
 * - List repository labels: https://docs.github.com/en/rest/issues/labels#list-labels-for-a-repository
 */
import { mentionsUrl, pullRequestLinkComment, referencesIssue } from "./pull-request-link.ts";
import type { PullRequestLink } from "./pull-request-link.ts";
import { ISSUE_TEXT_HISTORY_QUERY, parseIssueTextHistory } from "./github-issue-history.ts";
import type {
  GitHubIssueTextHistory,
  GitHubIssueTextHistoryResponse,
} from "./github-issue-history.ts";

export interface GitHubIssue {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state?: "open" | "closed";
  labels?: Array<{ name: string }>;
  assignee?: { login: string } | null;
  user?: { login: string } | null;
  created_at?: string;
  updated_at?: string;
}

/** An issue that blocks another, from the issue dependencies API. */
export interface GitHubIssueBlocker {
  number: number;
  /** `owner/repo` of the blocking issue, when the payload names it. */
  repository?: string;
  state?: "open" | "closed";
}

/** `owner/repo` of an issue payload, from `repository.full_name` or `repository_url`. */
function repositorySlug(issue: Record<string, unknown>): string | undefined {
  const repository = issue.repository;
  if (typeof repository === "object" && repository !== null) {
    const fullName = (repository as Record<string, unknown>).full_name;
    if (typeof fullName === "string" && fullName.includes("/")) return fullName;
  }
  const url = issue.repository_url;
  if (typeof url === "string") {
    const match = url.match(/\/repos\/([^/]+\/[^/]+)\/?$/);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export interface GitHubIssueComment {
  id: number;
  /** Comment body in markdown. */
  body: string;
  user: { login: string } | null;
  created_at: string;
  updated_at: string;
}

export interface GitHubRepository {
  id: number;
  name: string;
  full_name: string;
  owner: { login: string };
}

export interface GitHubLabel {
  name: string;
  description: string | null;
}

/**
 * Whether a GitHub 403 is a (primary or secondary) rate limit rather than a
 * permission denial.
 */
function isRateLimited(response: Response, body: string): boolean {
  if (response.headers.get("x-ratelimit-remaining") === "0") return true;
  if (response.headers.get("retry-after") !== null) return true;
  return /rate limit/i.test(body);
}

/**
 * Longest one GitHub API request (response and body) may take. `fetch` has no
 * deadline of its own, so a connection that stalls would otherwise leave the
 * caller, such as a worker's polling tick, waiting forever without an error.
 */
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

/** Turn the abort of a timed-out request into an error that names it. */
function describeTimeout(error: unknown, method: string, endpoint: string, ms: number): unknown {
  if (!(error instanceof Error) || error.name !== "TimeoutError") return error;
  const path = endpoint.split("?")[0];
  return new Error(`GitHub API request timed out after ${ms / 1000}s (${method} ${path})`);
}

/**
 * A fixed token, or a getter called before every request so a token that
 * expires (a GitHub user token) is refreshed right before use. A getter's
 * `reportRejected` is called when GitHub answers 401 to its token.
 */
export type GitHubClientToken =
  | string
  | ((() => Promise<string>) & { reportRejected?: (token: string) => Promise<void> });

export class GitHubClient {
  private token: GitHubClientToken;
  private owner: string;
  private repo: string;
  private baseUrl = "https://api.github.com";
  private requestTimeoutMs: number;
  /** Set once the dependencies API answered 403 (warned once per client). */
  private warnedDependenciesForbidden = false;

  /**
   * Create a GitHub REST API client for a single repository.
   *
   * @param config - Token and target `owner`/`repo`; `requestTimeoutMs`
   *   bounds each request (default {@link GITHUB_REQUEST_TIMEOUT_MS}).
   */
  constructor(config: {
    token: GitHubClientToken;
    owner: string;
    repo: string;
    requestTimeoutMs?: number;
  }) {
    this.token = config.token;
    this.owner = config.owner;
    this.repo = config.repo;
    this.requestTimeoutMs = config.requestTimeoutMs ?? GITHUB_REQUEST_TIMEOUT_MS;
  }

  /**
   * Send an authenticated request to the GitHub REST API.
   *
   * @param endpoint - API path (e.g. `/repos/owner/repo/issues`).
   * @param method - HTTP method (default `GET`).
   * @param body - Optional JSON request body.
   * @returns Parsed JSON response body.
   * @throws When the response status is not OK.
   */
  private async request<T>(
    endpoint: string,
    method: string = "GET",
    body?: Record<string, unknown>,
  ): Promise<T> {
    const response = await this.send(endpoint, method, body);
    try {
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`GitHub API error (${response.status}): ${errorText}`);
      }
      return (await response.json()) as T;
    } catch (error) {
      // The deadline also covers reading the body.
      throw describeTimeout(error, method, endpoint, this.requestTimeoutMs);
    }
  }

  /**
   * Send an authenticated request and return the raw response. The request
   * (including its body) is aborted after the client's request timeout.
   */
  private async send(
    endpoint: string,
    method: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    const url = `${this.baseUrl}${endpoint}`;
    const token = typeof this.token === "string" ? this.token : await this.token();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };

    const options: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    };

    if (body && method !== "GET") {
      headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      throw describeTimeout(error, method, endpoint, this.requestTimeoutMs);
    }
    if (response.status === 401 && typeof this.token !== "string") {
      await this.token.reportRejected?.(token);
    }
    return response;
  }

  /**
   * Issues that block this one, from GitHub's issue dependencies API
   * (`GET /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by`).
   *
   * @param issueNumber - Issue number in the configured repo.
   * @returns Blockers (up to 100), or `null` when the API is not available for
   *   this repository or account (404/410), or the token may not read issue
   *   dependencies (a 403 that is not a rate limit), so callers can treat
   *   that as "no blockers" rather than a failure.
   * @throws When the API request fails for another reason (including a
   *   rate-limited 403, which is transient).
   */
  async listIssueBlockedBy(issueNumber: number): Promise<GitHubIssueBlocker[] | null> {
    const response = await this.send(
      `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/dependencies/blocked_by?per_page=100`,
      "GET",
    );
    if (response.status === 404 || response.status === 410) return null;
    if (!response.ok) {
      const errorText = await response.text();
      if (response.status === 403 && !isRateLimited(response, errorText)) {
        if (!this.warnedDependenciesForbidden) {
          this.warnedDependenciesForbidden = true;
          console.warn(
            `⚠️  GitHub token cannot read issue dependencies in ${this.owner}/${this.repo} ` +
              `(403); issues are not held back on their blockers`,
          );
        }
        return null;
      }
      throw new Error(`GitHub API error (${response.status}): ${errorText}`);
    }
    const data: unknown = await response.json();
    if (!Array.isArray(data)) return [];
    const blockers: GitHubIssueBlocker[] = [];
    for (const entry of data as unknown[]) {
      if (typeof entry !== "object" || entry === null) continue;
      const issue = entry as Record<string, unknown>;
      if (typeof issue.number !== "number") continue;
      const repository = repositorySlug(issue);
      blockers.push({
        number: issue.number,
        ...(repository ? { repository } : {}),
        ...(issue.state === "open" || issue.state === "closed" ? { state: issue.state } : {}),
      });
    }
    return blockers;
  }

  /**
   * Create an issue in the configured repository.
   *
   * @param title - Issue title.
   * @param body - Issue body (markdown).
   * @param labels - Optional label names to apply.
   * @returns Created issue number, URL, title, and body.
   * @throws When the GitHub API request fails.
   */
  async createIssue(title: string, body: string, labels?: string[]): Promise<GitHubIssue> {
    const data: Record<string, unknown> = {
      title,
      body,
    };

    if (labels && labels.length > 0) {
      data.labels = labels;
    }

    return this.request<GitHubIssue>(`/repos/${this.owner}/${this.repo}/issues`, "POST", data);
  }

  /**
   * Fetch an issue by number.
   *
   * @param issueNumber - Issue number in the configured repo.
   * @returns Issue metadata.
   * @throws When the issue is not found or the API request fails.
   */
  async getIssue(issueNumber: number): Promise<GitHubIssue> {
    return this.request<GitHubIssue>(`/repos/${this.owner}/${this.repo}/issues/${issueNumber}`);
  }

  /**
   * Partially update an existing issue.
   *
   * @param issueNumber - Issue number to update.
   * @param updates - Fields to patch (title, body, labels).
   * @returns Updated issue metadata.
   * @throws When the GitHub API request fails.
   */
  async updateIssue(
    issueNumber: number,
    updates: {
      title?: string;
      body?: string;
      labels?: string[];
      state?: "open" | "closed";
    },
  ): Promise<GitHubIssue> {
    return this.request<GitHubIssue>(
      `/repos/${this.owner}/${this.repo}/issues/${issueNumber}`,
      "PATCH",
      updates,
    );
  }

  /**
   * Create a sub-issue and append a task-list reference on the parent issue.
   *
   * @param parentNumber - Parent issue number.
   * @param title - Sub-issue title.
   * @param description - Optional sub-issue body.
   * @returns Created sub-issue metadata.
   * @throws When issue creation or parent update fails.
   */
  async createSubtask(
    parentNumber: number,
    title: string,
    description?: string,
  ): Promise<GitHubIssue> {
    // Create the subtask as a new issue
    const subtask = await this.createIssue(title, description || "");

    // Add a task list item to the parent issue body
    const parent = await this.getIssue(parentNumber);
    const parentBody = parent.body || "";
    const taskListItem = `- [ ] #${subtask.number}`;

    // Check if there's already a subtasks section
    const subtasksHeader = "## Subtasks";
    let newBody: string;

    if (parentBody.includes(subtasksHeader)) {
      // Append to existing subtasks section
      newBody = parentBody.replace(subtasksHeader, `${subtasksHeader}\n${taskListItem}`);
    } else {
      // Add new subtasks section
      newBody = parentBody
        ? `${parentBody}\n\n${subtasksHeader}\n${taskListItem}`
        : `${subtasksHeader}\n${taskListItem}`;
    }

    await this.updateIssue(parentNumber, { body: newBody });

    return subtask;
  }

  /**
   * Add a `Part of #N` epic reference to an issue body (idempotent).
   *
   * @param issueNumber - Child issue number.
   * @param epicNumber - Epic issue number.
   * @throws When the GitHub API request fails.
   */
  async linkToEpic(issueNumber: number, epicNumber: number): Promise<void> {
    // Add a reference to the epic in the issue body
    const issue = await this.getIssue(issueNumber);
    const currentBody = issue.body || "";

    const epicReference = `Part of #${epicNumber}`;

    // Avoid duplicate references
    if (currentBody.includes(epicReference)) {
      return;
    }

    const newBody = currentBody ? `${currentBody}\n\n${epicReference}` : epicReference;

    await this.updateIssue(issueNumber, { body: newBody });
  }

  /**
   * Verify the token alone with `GET /user`.
   *
   * @throws When GitHub rejects the token or the request fails.
   */
  async verifyToken(): Promise<void> {
    await this.request<unknown>("/user");
  }

  /**
   * Verify the token can see the configured repository (`GET /repos/{owner}/{repo}`).
   *
   * GitHub answers 404 for a private repo the token cannot access, so 404 and a
   * permission-denied 403 both read as "no access". A rate-limited 403 keeps
   * the API-error shape (with the limit signal) because it is transient.
   *
   * @throws When the repo is not visible to the token or the request fails.
   */
  async verifyRepoAccess(): Promise<void> {
    await this.fetchRepository();
  }

  /**
   * Whether the configured repository has GitHub Issues turned on (forks have
   * them off by default).
   *
   * @returns `undefined` when the answer does not say.
   * @throws Like {@link verifyRepoAccess}.
   */
  async hasIssuesEnabled(): Promise<boolean | undefined> {
    const response = await this.fetchRepository();
    const repository = (await response.json()) as { has_issues?: unknown };
    return typeof repository.has_issues === "boolean" ? repository.has_issues : undefined;
  }

  /** The configured repository's successful response; see {@link verifyRepoAccess} for errors. */
  private async fetchRepository(): Promise<Response> {
    const slug = `${this.owner}/${this.repo}`;
    const response = await this.send(
      `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`,
      "GET",
    );
    if (response.ok) return response;
    if (response.status === 404 || response.status === 403) {
      const body = await response.text();
      // GitHub reuses 403 for primary/secondary rate limits and abuse
      // detection. Carry that signal (body or headers) in the API-error shape
      // so callers do not read a transient limit as a rejected credential.
      if (response.status === 403 && isRateLimited(response, body)) {
        const header =
          response.headers.get("x-ratelimit-remaining") === "0"
            ? "x-ratelimit-remaining: 0"
            : response.headers.get("retry-after") !== null
              ? `retry-after: ${response.headers.get("retry-after")}`
              : "rate limit";
        throw new Error(`GitHub API error (403): ${body.trim() || "Forbidden"} (${header})`);
      }
      throw new Error(
        `GitHub token cannot access ${slug} (HTTP ${response.status}): check GITHUB_REPO and that the token is granted this repository`,
      );
    }
    throw new Error(`GitHub API error (${response.status}) checking ${slug}`);
  }

  /**
   * Whether the configured repository is visible to everyone.
   *
   * @returns `undefined` when the answer does not say.
   * @throws When the GitHub API request fails.
   */
  async getRepositoryVisibility(): Promise<"public" | "private" | undefined> {
    const repository = await this.request<{ private?: unknown }>(
      `/repos/${this.owner}/${this.repo}`,
    );
    if (typeof repository.private !== "boolean") return undefined;
    return repository.private ? "private" : "public";
  }

  /**
   * When an issue's body was edited, labels applied and title changed.
   *
   * @param issueNumber - Issue number in the configured repo.
   * @throws When the GraphQL request fails or returns no issue.
   */
  async getIssueTextHistory(issueNumber: number): Promise<GitHubIssueTextHistory> {
    const response = await this.request<GitHubIssueTextHistoryResponse>("/graphql", "POST", {
      query: ISSUE_TEXT_HISTORY_QUERY,
      variables: { owner: this.owner, repo: this.repo, number: issueNumber },
    });
    return parseIssueTextHistory(response);
  }

  /**
   * List repositories for the authenticated user.
   *
   * @returns Up to 100 repository records.
   * @throws When the GitHub API request fails.
   */
  async getRepositories(): Promise<GitHubRepository[]> {
    return this.request<GitHubRepository[]>("/user/repos?per_page=100");
  }

  /**
   * List labels defined on the configured repository (paginated until exhausted or cap).
   *
   * Soft-capped at {@link maxLabels} (default 500). When `truncated` is true,
   * more labels may exist — validation of a selected set should page without
   * the cap rather than rejecting missing names as unknown.
   *
   * @param maxLabels - Soft upper bound on labels returned (default 500).
   * @returns Label records plus whether the soft cap truncated the catalog.
   * @throws When the GitHub API request fails.
   */
  async getLabels(maxLabels: number = 500): Promise<{ labels: GitHubLabel[]; truncated: boolean }> {
    const labels: GitHubLabel[] = [];
    // Keep per_page fixed: GitHub's `page` offset is relative to per_page, so
    // shrinking the last request would re-fetch earlier items.
    const pageSize = 100;
    let page = 1;
    let truncated = false;

    while (labels.length < maxLabels) {
      const batch = await this.request<GitHubLabel[]>(
        `/repos/${this.owner}/${this.repo}/labels?per_page=${pageSize}&page=${page}`,
      );
      labels.push(...batch);
      if (batch.length < pageSize) {
        break;
      }
      page += 1;
      if (labels.length >= maxLabels) {
        // Full page hit the soft cap — probe one more page before claiming
        // truncation (exact multiples of pageSize would otherwise false-positive).
        const sentinel = await this.request<GitHubLabel[]>(
          `/repos/${this.owner}/${this.repo}/labels?per_page=${pageSize}&page=${page}`,
        );
        truncated = sentinel.length > 0;
        break;
      }
    }

    // A short final page can overshoot the soft cap before we break; slicing
    // must still report truncated so callers exhaust before treating misses as unknown.
    return {
      labels: labels.slice(0, maxLabels),
      truncated: truncated || labels.length > maxLabels,
    };
  }

  /**
   * Whether the repository has a label with this name (GitHub matches label
   * names case-insensitively).
   *
   * @param name - Label name.
   * @returns True when the label exists.
   * @throws When the GitHub API request fails for another reason than 404.
   */
  async hasLabel(name: string): Promise<boolean> {
    const response = await this.send(
      `/repos/${this.owner}/${this.repo}/labels/${encodeURIComponent(name)}`,
      "GET",
    );
    if (response.status === 404) return false;
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`GitHub API error (${response.status}): ${errorText}`);
    }
    return true;
  }

  /**
   * Create a repository label.
   *
   * @param name - Label name.
   * @param options - Hex color without `#`, and an optional description.
   * @throws When the GitHub API request fails.
   */
  async createLabel(name: string, options: { color: string; description?: string }): Promise<void> {
    await this.request(`/repos/${this.owner}/${this.repo}/labels`, "POST", {
      name,
      color: options.color,
      ...(options.description ? { description: options.description } : {}),
    });
  }

  /**
   * Add labels to an issue (does not remove existing labels).
   *
   * @param issueNumber - Target issue number.
   * @param labels - Label names to add.
   * @throws When the GitHub API request fails.
   */
  async addLabels(issueNumber: number, labels: string[]): Promise<void> {
    await this.request(`/repos/${this.owner}/${this.repo}/issues/${issueNumber}/labels`, "POST", {
      labels,
    });
  }

  /**
   * List comments on an issue (oldest first).
   *
   * @param issueNumber - Target issue number.
   * @param page - 1-based page of 100 comments.
   * @returns Up to 100 comment records.
   * @throws When the GitHub API request fails.
   */
  async listIssueComments(issueNumber: number, page: number = 1): Promise<GitHubIssueComment[]> {
    return this.request<GitHubIssueComment[]>(
      `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/comments?per_page=100${page > 1 ? `&page=${page}` : ""}`,
    );
  }

  /**
   * Link a pull request from an issue with one comment. Nothing is posted when
   * GitHub links them itself (same repository, issue referenced in the
   * description) or when a comment already has the URL.
   *
   * @throws When reading the comments or posting fails.
   */
  async linkPullRequest(issueNumber: number, link: PullRequestLink): Promise<void> {
    if (await this.isReferencedByPullRequest(issueNumber, link.url)) return;
    for (let page = 1; ; page += 1) {
      const comments = await this.listIssueComments(issueNumber, page);
      if (comments.some((comment) => mentionsUrl(comment.body ?? "", link.url))) return;
      if (comments.length < 100) break;
    }
    await this.createIssueComment(issueNumber, pullRequestLinkComment(link));
  }

  /** Whether `url` is a pull request of this repository that references the issue. */
  private async isReferencedByPullRequest(issueNumber: number, url: string): Promise<boolean> {
    const projectPath = `${this.owner}/${this.repo}`;
    const projectUrl = `https://github.com/${projectPath}`;
    const prefix = `${projectUrl}/pull/`.toLowerCase();
    if (!url.toLowerCase().startsWith(prefix)) return false;
    try {
      // A pull request is also an issue, so this needs no extra permission.
      const pull = await this.getIssue(Number.parseInt(url.slice(prefix.length), 10));
      return referencesIssue(pull.body ?? "", { number: issueNumber, projectPath, projectUrl });
    } catch {
      // Unknown: a comment is better than no link.
      return false;
    }
  }

  /**
   * Post a markdown comment on an issue.
   *
   * @param issueNumber - Target issue number.
   * @param body - Comment body (markdown).
   * @returns Created comment record.
   * @throws When the GitHub API request fails.
   */
  async createIssueComment(issueNumber: number, body: string): Promise<GitHubIssueComment> {
    return this.request<GitHubIssueComment>(
      `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/comments`,
      "POST",
      { body },
    );
  }

  /**
   * Update an existing issue comment's markdown body.
   *
   * @param commentId - Comment id (not the issue number).
   * @param body - New comment body (markdown).
   * @throws When the GitHub API request fails.
   */
  async updateIssueComment(commentId: number, body: string): Promise<void> {
    await this.request(`/repos/${this.owner}/${this.repo}/issues/comments/${commentId}`, "PATCH", {
      body,
    });
  }

  /**
   * Remove a label from an issue. Missing labels are ignored.
   *
   * @param issueNumber - Target issue number.
   * @param label - Label name to remove.
   * @throws When the GitHub API request fails for reasons other than 404.
   */
  async removeLabel(issueNumber: number, label: string): Promise<void> {
    try {
      await this.request(
        `/repos/${this.owner}/${this.repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
        "DELETE",
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("(404)")) {
        return;
      }
      throw error;
    }
  }

  /**
   * Search issues using GitHub's issue search syntax.
   *
   * Query syntax: GitHub search qualifiers scoped to this repository, e.g.
   *   `is:open label:bug`
   *   `is:open assignee:@me`
   *   `is:open "some text"`
   *
   * The client automatically prepends `repo:<owner>/<repo> is:issue` unless
   * the query already contains a `repo:` qualifier, so callers only need to
   * supply additional filter qualifiers.
   *
   * Note: the search API is rate-limited to 30 requests/minute and returns at
   * most 100 results per page (only the first page is fetched).
   *
   * Full syntax: https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests
   *
   * @param query - GitHub search qualifiers.
   * @returns Matching issues (first 100) and the total match count.
   * @throws When the GitHub API request fails.
   */
  async searchIssues(query: string): Promise<{ issues: GitHubIssue[]; total: number }> {
    const scoped = query.includes("repo:")
      ? query
      : `repo:${this.owner}/${this.repo} is:issue ${query}`.trim();

    const data = await this.request<{ total_count: number; items: GitHubIssue[] }>(
      `/search/issues?q=${encodeURIComponent(scoped)}&per_page=100`,
    );

    // The search endpoint also matches pull requests when `is:issue` is
    // overridden by the caller; filter anything carrying a pull_request key.
    const issues = data.items.filter(
      (item) => !("pull_request" in (item as unknown as Record<string, unknown>)),
    );

    return { issues, total: data.total_count };
  }
}
