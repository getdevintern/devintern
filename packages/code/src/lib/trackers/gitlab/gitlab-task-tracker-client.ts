import { transitionIssueStatus } from "../shared/issue-status-policy";
/**
 * GitLab implementation of the platform-agnostic {@link TaskTrackerClient}.
 *
 * Delegates REST calls to {@link GitLabClient} from `@devintern/task-trackers`.
 * Issue bodies and comments are markdown, so shared markdown comment
 * formatters are posted as-is.
 *
 * Status transitions are label-based: transitioning to a status adds the
 * matching project label and removes other configured status labels (see
 * `statusLabels`). Transitioning to `closed`/`done` closes the issue instead.
 * Estimation has no native field, so estimation runs in comment-only mode.
 */

import {
  fetchWithPinnedAuth,
  GitLabClient,
  sanitizeGitlabBaseUrl,
  uniqueAttachmentTarget,
} from "@devintern/task-trackers";
import type { GitLabIssue, GitLabLinkedIssue, PullRequestLink } from "@devintern/task-trackers";
import type {
  Comment,
  DetailedRelatedIssue,
  FormattedTaskDetails,
  LinkedResource,
  Task,
  TaskTrackerCommentContent,
} from "../../../types/task-tracker";
import { TaskTrackerError } from "../../../types/task-tracker";
import type { TaskBlocker, TaskTrackerClient, TrackerIssueReference } from "../client";
import {
  ESTIMATION_COMMENT_MARKER,
  formatAssessmentFailureMarkdown,
  formatClarityAssessmentMarkdown,
  formatEstimationCommentMarkdown,
  formatImplementationCommentMarkdown,
  formatIncompleteImplementationCommentMarkdown,
  isDevInternCommentText,
  isAutomationFailureCommentText,
} from "../shared/markdown-comment-formatter";
import type {
  ClarityAssessmentLike,
  EstimationResultLike,
} from "../shared/markdown-comment-formatter";
import { resolveAttachmentPath } from "../shared/attachment-path";
import { mkdirSync, writeFileSync } from "fs";

/** Candidate upload links in issue markdown; {@link parseUploadUrl} decides. */
const GITLAB_ATTACHMENT_URL_REGEX = /https?:\/\/[^\s)"'\]]+\/uploads\/[^\s)"'\]]+/g;

/**
 * Path of an upload below the instance URL: `<project>(/-)/uploads/<secret>/<filename>`,
 * where `<project>` may also be `-/project/<id>`.
 */
const GITLAB_UPLOAD_PATH_REGEX = /^\/(.+)\/uploads\/([0-9a-f]{32})\/([^/?#]+)$/i;

/**
 * Read the secret and file name from an upload link on this instance. The URL
 * is attacker-writable, so the normalized path is checked, never the raw string:
 * `/uploads/` in a query string or before `..` segments does not count.
 *
 * @returns `null` for anything that is not an upload link on this instance.
 */
function parseUploadUrl(url: string, baseUrl: string): { secret: string; filename: string } | null {
  try {
    const parsed = new URL(url);
    const base = new URL(baseUrl);
    const basePath = base.pathname.replace(/\/+$/, "");
    if (parsed.origin !== base.origin || !parsed.pathname.startsWith(`${basePath}/`)) return null;
    const match = parsed.pathname.slice(basePath.length).match(GITLAB_UPLOAD_PATH_REGEX);
    if (!match || match[1].split("/")[0] === "api") return null;
    return { secret: match[2], filename: decodeURIComponent(match[3]) };
  } catch {
    // Malformed URL or percent-encoding.
    return null;
  }
}

/**
 * Extract a GitLab issue iid from a raw CLI argument, accepting `123`,
 * `#123`, `group/sub/repo#123`, and full issue URLs (with or without the
 * `/-/` path segment).
 *
 * The `group/sub/repo#n` shape is distinct from GitHub's `owner/repo#n`
 * because subgroups make multi-segment paths unambiguous — but both parsers
 * accept bare numbers, so callers must not mix tracker ids.
 *
 * @returns Issue iid as a string, or `null` when the value has none of those shapes.
 */
export function parseGitLabIssueReference(value: string): string | null {
  const urlMatch = value.match(/\/([^/]+(?:\/[^/]+)+)\/(?:-\/)?issues\/(\d+)/);
  if (urlMatch) return urlMatch[2];

  // A project path prefix must contain at least one slash so Jira-style keys
  // like `PROJ-123` are never mistaken for issue numbers.
  const refMatch = value.match(/^(?:[\w.-]+(?:\/[\w.-]+)+)?#?(\d+)$/);
  if (refMatch && /[#/]/.test(value)) return refMatch[1];

  const bareMatch = value.match(/^#?(\d+)$/);
  return bareMatch ? bareMatch[1] : null;
}

export class GitLabTaskTrackerClient implements TaskTrackerClient {
  private gitlabClient: GitLabClient;
  private token: string;
  private baseUrl: string;
  /** Mutually exclusive status label names swapped on transition. */
  private statusLabels: string[];
  /** Configured project path (`group/sub/repo`) or numeric id. */
  private projectPath: string;

  constructor(
    token: string,
    projectPath: string,
    options?: { baseUrl?: string; statusLabels?: string[] },
  ) {
    this.token = token;
    this.baseUrl = sanitizeGitlabBaseUrl(options?.baseUrl);
    this.projectPath = projectPath;
    this.gitlabClient = new GitLabClient({ token, projectPath, baseUrl: this.baseUrl });
    this.statusLabels = options?.statusLabels ?? [];
  }

  // ------------------------------------------------------------------
  // Core task operations
  // ------------------------------------------------------------------

  async getTask(taskKey: string): Promise<Task> {
    const issue = await this.gitlabClient.getIssue(this.toIssueIid(taskKey));
    return this.normalizeIssue(issue);
  }

  async searchTasks(query: string): Promise<{ tasks: Task[]; total: number }> {
    const result = await this.gitlabClient.searchIssues(query);
    return {
      tasks: result.issues.map((issue) => this.normalizeIssue(issue)),
      total: result.total,
    };
  }

  /**
   * Linked issues the ticket "is blocked by". Blocking links need GitLab
   * Premium; on Free every link is `relates_to`, so the ticket reports no
   * blockers. A blocker in this project is keyed by its iid, like polled
   * tasks; one in another project is keyed `group/project#iid`.
   */
  async getBlockers(taskKey: string): Promise<TaskBlocker[]> {
    const links = await this.gitlabClient.listIssueLinks(this.toIssueIid(taskKey));
    return links
      .filter((link) => link.link_type === "is_blocked_by")
      .map((link) => ({
        key: this.blockerKey(link),
        ...(link.state ? { done: link.state === "closed", status: link.state } : {}),
      }));
  }

  async getComments(taskKey: string): Promise<Comment[]> {
    const comments = await this.gitlabClient.listIssueComments(this.toIssueIid(taskKey));
    const filtered = comments.filter((c) => !isDevInternCommentText(c.body || ""));

    const filteredCount = comments.length - filtered.length;
    if (filteredCount > 0) {
      console.log(`🔍 Filtered out ${filteredCount} @devintern/code comment(s) from #${taskKey}`);
    }

    return filtered.map((c) => ({
      id: String(c.id),
      author: c.author?.username || "Unknown",
      body: c.body || "",
      created: c.created_at,
      updated: c.updated_at,
    }));
  }

  async transitionStatus(taskKey: string, statusName: string): Promise<void> {
    const number = this.toIssueIid(taskKey);
    const client = this.gitlabClient;
    await transitionIssueStatus(statusName, this.statusLabels, {
      scope: "project",
      getLabels: (limit) => client.getLabels(limit),
      getIssue: async () => {
        const issue = await client.getIssue(number);
        return { labels: issue.labels ?? [], closed: issue.state === "closed" };
      },
      close: async () => {
        await client.updateIssue(number, { state: "closed" });
      },
      reopen: async () => {
        await client.updateIssue(number, { state: "opened" });
      },
      addLabel: async (name) => {
        await client.addLabels(number, [name]);
      },
      removeLabel: async (name) => {
        await client.removeLabel(number, name);
      },
    });
  }

  /** Undefined when only a numeric project id is known, which no reference can use. */
  issueReference(task: Task): TrackerIssueReference | undefined {
    const issue = task.raw as GitLabIssue;
    const projectUrl = issue.web_url?.match(/^(.+?)\/(?:-\/)?(?:issues|work_items)\/\d+$/)?.[1];
    const projectPath = projectUrl?.startsWith(`${this.baseUrl}/`)
      ? projectUrl.slice(this.baseUrl.length + 1)
      : this.projectPath;
    if (/^\d+$/.test(projectPath)) return undefined;
    return { provider: "gitlab", instanceUrl: this.baseUrl, projectPath, number: issue.iid };
  }

  actionedStatusLabels(): string[] {
    return [...this.statusLabels];
  }

  extractDescriptionText(task: Task): string {
    return (task.raw as GitLabIssue).description || "";
  }

  // ------------------------------------------------------------------
  // Related work
  // ------------------------------------------------------------------

  extractLinkedResources(task: Task): LinkedResource[] {
    const issue = task.raw as GitLabIssue;
    const resources: LinkedResource[] = [];

    const urlRegex = /(https?:\/\/[^\s)]+)/g;
    const body = issue.description || "";
    let match: RegExpExecArray | null;
    while ((match = urlRegex.exec(body)) !== null) {
      resources.push({
        type: "description_link",
        url: match[1],
        description: match[1],
      });
    }

    return resources;
  }

  async getRelatedWorkItems(_task: Task): Promise<DetailedRelatedIssue[]> {
    return [];
  }

  formatTaskDetails(
    task: Task,
    comments: Comment[],
    linkedResources: LinkedResource[],
    relatedIssues: DetailedRelatedIssue[],
  ): FormattedTaskDetails {
    return {
      key: task.key,
      summary: task.summary,
      description: task.description,
      renderedDescription: task.renderedDescription,
      issueType: task.issueType,
      status: task.status,
      priority: task.priority,
      assignee: task.assignee,
      reporter: task.reporter,
      created: task.created,
      updated: task.updated,
      labels: task.labels,
      components: task.components,
      fixVersions: task.fixVersions,
      linkedResources,
      relatedIssues,
      comments,
      attachments: [],
    };
  }

  // ------------------------------------------------------------------
  // Attachments (scan upload links embedded in the issue body)
  // ------------------------------------------------------------------

  async downloadAttachments(taskKey: string, outputDir: string): Promise<Map<string, string>> {
    const issue = await this.gitlabClient.getIssue(this.toIssueIid(taskKey));
    return this.downloadAttachmentsFromContent(issue.description || "", outputDir);
  }

  async downloadAttachmentsFromContent(
    htmlContent: string,
    outputDir: string,
    existingMap?: Map<string, string>,
  ): Promise<Map<string, string>> {
    const result = existingMap ?? new Map<string, string>();
    const urls = htmlContent.match(GITLAB_ATTACHMENT_URL_REGEX) || [];

    for (const url of urls) {
      const upload = parseUploadUrl(url, this.baseUrl);
      if (!upload || result.has(url)) continue;
      // Decoding can reintroduce separators (`%2F..%2F`).
      const resolved = resolveAttachmentPath(outputDir, upload.filename);
      if (!resolved) continue;
      const { filePath } = uniqueAttachmentTarget(resolved, result);
      try {
        const response = await this.fetchUpload(upload.secret, upload.filename);
        if (!response.ok) continue;
        // A sign-in page answers 200 too; saving it would replace the real link.
        const isHtml = response.headers.get("content-type")?.startsWith("text/html");
        if (isHtml && !/\.html?$/i.test(resolved.filename)) continue;
        const buffer = await response.arrayBuffer();
        mkdirSync(outputDir, { recursive: true });
        writeFileSync(filePath, Buffer.from(buffer));
        result.set(url, filePath);
      } catch {
        // Skip attachments that fail to download
      }
    }

    return result;
  }

  /**
   * Download an upload of the configured project through the API (GitLab 17.4+),
   * which accepts the PAT where the web upload URL may not. The token is sent to
   * this one URL only, never to a redirect target.
   */
  private fetchUpload(secret: string, filename: string): Promise<Response> {
    const url = new URL(
      `${this.baseUrl}/api/v4/projects/${encodeURIComponent(this.projectPath)}` +
        `/uploads/${secret}/${encodeURIComponent(filename)}`,
    );
    return fetchWithPinnedAuth(
      url.href,
      { "PRIVATE-TOKEN": this.token },
      (hop) => hop.href === url.href,
    );
  }

  // ------------------------------------------------------------------
  // Comments
  // ------------------------------------------------------------------

  async linkPullRequest(taskKey: string, link: PullRequestLink): Promise<void> {
    await this.gitlabClient.linkPullRequest(this.toIssueIid(taskKey), link);
  }

  async postComment(taskKey: string, content: TaskTrackerCommentContent): Promise<void> {
    await this.gitlabClient.createIssueComment(this.toIssueIid(taskKey), content.body);
  }

  async postImplementationComment(
    taskKey: string,
    agentOutput: string,
    taskSummary?: string,
  ): Promise<void> {
    const body = formatImplementationCommentMarkdown(agentOutput, taskSummary);
    await this.gitlabClient.createIssueComment(this.toIssueIid(taskKey), body);
    console.log(`✅ Successfully posted implementation comment to #${taskKey}`);
  }

  async postClarityComment(taskKey: string, assessment: unknown): Promise<void> {
    const body = formatClarityAssessmentMarkdown(assessment as ClarityAssessmentLike);
    await this.gitlabClient.createIssueComment(this.toIssueIid(taskKey), body);
    console.log(`✅ Successfully posted clarity assessment to #${taskKey}`);
  }

  async postIncompleteImplementationComment(
    taskKey: string,
    agentOutput: string,
    taskSummary?: string,
  ): Promise<void> {
    const body = formatIncompleteImplementationCommentMarkdown(agentOutput, taskSummary);
    await this.gitlabClient.createIssueComment(this.toIssueIid(taskKey), body);
    console.log(`✅ Successfully posted incomplete implementation comment to #${taskKey}`);
  }

  async hasIncompleteImplementationMarker(taskKey: string): Promise<boolean> {
    try {
      const comments = await this.gitlabClient.listIssueComments(this.toIssueIid(taskKey));
      return comments.some((c) => isAutomationFailureCommentText(c.body || ""));
    } catch (error) {
      console.warn(`Failed to check for duplicate comments: ${error}`);
      return false;
    }
  }

  async postAssessmentFailure(
    taskKey: string,
    failureType: "max-turns" | "parse-error",
    _rawOutput: string,
  ): Promise<void> {
    await this.gitlabClient.createIssueComment(
      this.toIssueIid(taskKey),
      formatAssessmentFailureMarkdown(failureType),
    );
  }

  // ------------------------------------------------------------------
  // Estimation (comment-only; GitLab issues have no estimation field)
  // ------------------------------------------------------------------

  async findEstimationComment(
    taskKey: string,
  ): Promise<{ commentId: string; created: string; updated: string } | null> {
    try {
      const comments = await this.gitlabClient.listIssueComments(this.toIssueIid(taskKey));
      const existing = comments.find((c) => (c.body || "").includes(ESTIMATION_COMMENT_MARKER));
      return existing
        ? {
            commentId: String(existing.id),
            created: existing.created_at,
            updated: existing.updated_at || existing.created_at,
          }
        : null;
    } catch (error) {
      console.warn(`⚠️  Failed to check for estimation comment on #${taskKey}: ${error}`);
      return null;
    }
  }

  async discoverEstimationField(_taskKey?: string): Promise<string | null> {
    return null;
  }

  async updateEstimation(_taskKey: string, _fieldId: string, _value: number): Promise<void> {
    throw new TaskTrackerError(
      "GitLab issues have no estimation field. Estimates are posted as comments only.",
    );
  }

  async postEstimationComment(taskKey: string, result: unknown): Promise<void> {
    const body = formatEstimationCommentMarkdown(result as EstimationResultLike);
    await this.gitlabClient.createIssueComment(this.toIssueIid(taskKey), body);
  }

  async updateEstimationComment(
    taskKey: string,
    commentId: string,
    result: unknown,
  ): Promise<void> {
    const body = formatEstimationCommentMarkdown(result as EstimationResultLike);
    await this.gitlabClient.updateIssueComment(this.toIssueIid(taskKey), Number(commentId), body);
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  private toIssueIid(taskKey: string): number {
    const parsed = parseGitLabIssueReference(taskKey);
    const issueIid = Number(parsed ?? taskKey);
    if (!Number.isInteger(issueIid) || issueIid <= 0) {
      throw new TaskTrackerError(
        `Invalid GitLab issue reference: "${taskKey}". Use an issue number (123, #123) or issue URL.`,
      );
    }
    return issueIid;
  }

  /** Task key of a linked issue: its iid in this project, else `path#iid`. */
  private blockerKey(link: GitLabLinkedIssue): string {
    const path = this.linkedProjectPath(link);
    if (/^\d+$/.test(this.projectPath)) {
      if (link.project_id === Number(this.projectPath)) return String(link.iid);
    } else if (!path || path.toLowerCase() === this.projectPath.toLowerCase()) {
      return String(link.iid);
    }
    return `${path ?? link.project_id}#${link.iid}`;
  }

  /** Project path of a linked issue, from its full reference or web URL. */
  private linkedProjectPath(link: GitLabLinkedIssue): string | undefined {
    const reference = link.references?.full?.match(/^(.+)#\d+$/);
    if (reference) return reference[1];
    const prefix = `${this.baseUrl}/`;
    if (!link.web_url?.startsWith(prefix)) return undefined;
    const match = link.web_url
      .slice(prefix.length)
      .match(/^(.+?)\/(?:-\/)?(?:issues|work_items)\/\d+/);
    return match?.[1];
  }

  private normalizeIssue(issue: GitLabIssue): Task {
    return {
      key: String(issue.iid),
      summary: issue.title,
      description: issue.description || undefined,
      issueType: "Issue",
      status: issue.state || "",
      assignee: issue.assignees?.[0]?.username,
      reporter: issue.author?.username || "Unknown",
      created: issue.created_at || "",
      updated: issue.updated_at || "",
      labels: (issue.labels ?? []).filter(Boolean),
      components: [],
      fixVersions: [],
      raw: issue,
    };
  }
}
