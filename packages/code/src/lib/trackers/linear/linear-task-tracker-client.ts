/**
 * Linear implementation of the platform-agnostic {@link TaskTrackerClient}.
 *
 * Delegates GraphQL calls to {@link LinearClient} from `@devintern/task-trackers`.
 * Issue bodies and comments are markdown, so shared markdown comment
 * formatters are posted as-is. Estimation is fully supported via Linear's
 * native `estimate` field.
 */

import { fetchWithPinnedAuth, LinearClient } from "@devintern/task-trackers";
import type {
  LinearAgentActivityContent,
  LinearAgentExternalUrl,
  LinearAgentPlanStep,
  LinearAgentPrompt,
  LinearClientAuth,
  LinearComment,
  LinearIssueDetail,
} from "@devintern/task-trackers";
import type {
  Comment,
  DetailedRelatedIssue,
  FormattedTaskDetails,
  LinkedResource,
  Task,
  TaskTrackerCommentContent,
} from "../../../types/task-tracker";
import { TaskNotFoundError, TaskTrackerError } from "../../../types/task-tracker";
import type { TaskBlocker, TaskTrackerClient } from "../client";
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
import { resolveAttachmentPath, uniqueAttachmentTarget } from "../shared/attachment-path";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";

/** URL pattern for Linear-hosted uploads embedded in issue/comment markdown. */
const LINEAR_UPLOAD_URL_REGEX = /https:\/\/uploads\.linear\.app\/[^\s)"'\]]+/g;

/**
 * Whether a URL points at Linear's upload host, the only place attachment
 * downloads may send the Linear credential.
 */
export function isLinearUploadUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && hostname === "uploads.linear.app";
  } catch {
    return false;
  }
}

/** State types an issue is not moved out of when work starts. */
const SETTLED_STATE_TYPES = new Set(["started", "completed", "canceled"]);

/**
 * Extract a Linear issue identifier (e.g. `ENG-42`) from a raw CLI argument,
 * accepting bare identifiers and linear.app issue URLs.
 *
 * @returns Uppercased identifier, or `null` when the value has neither shape.
 */
export function parseLinearIssueReference(value: string): string | null {
  const urlMatch = value.match(/linear\.app\/[^/]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)/);
  if (urlMatch) return urlMatch[1].toUpperCase();

  const bareMatch = value.match(/^([A-Za-z][A-Za-z0-9]*-\d+)$/);
  if (bareMatch) return bareMatch[1].toUpperCase();

  return null;
}

export class LinearTaskTrackerClient implements TaskTrackerClient {
  private linearClient: LinearClient;
  constructor(auth: LinearClientAuth) {
    this.linearClient = new LinearClient(auth);
  }

  // ------------------------------------------------------------------
  // Agent sessions (issues delegated to the OAuth app)
  // ------------------------------------------------------------------

  async createAgentActivity(
    agentSessionId: string,
    content: LinearAgentActivityContent,
  ): Promise<void> {
    await this.linearClient.createAgentActivity(agentSessionId, content);
  }

  async setAgentSessionPlan(agentSessionId: string, plan: LinearAgentPlanStep[]): Promise<void> {
    await this.linearClient.setAgentSessionPlan(agentSessionId, plan);
  }

  async setAgentSessionExternalUrls(
    agentSessionId: string,
    externalUrls: LinearAgentExternalUrl[],
  ): Promise<void> {
    await this.linearClient.setAgentSessionExternalUrls(agentSessionId, externalUrls);
  }

  async isIssueDelegatedToViewer(issueKey: string): Promise<boolean> {
    return this.linearClient.isIssueDelegatedToViewer(issueKey);
  }

  async getAgentSessionPrompts(agentSessionId: string): Promise<LinearAgentPrompt[]> {
    return this.linearClient.getAgentSessionPrompts(agentSessionId);
  }

  // ------------------------------------------------------------------
  // Core task operations
  // ------------------------------------------------------------------

  async getTask(taskKey: string): Promise<Task> {
    const issue = await this.linearClient.getIssueByIdentifier(taskKey);
    if (!issue) {
      throw new TaskNotFoundError(taskKey);
    }
    return this.normalizeIssue(issue);
  }

  async searchTasks(query: string): Promise<{ tasks: Task[]; total: number }> {
    const result = await this.linearClient.searchIssues(query);
    return {
      tasks: result.issues.map((issue) => this.normalizeIssue(issue)),
      total: result.total,
    };
  }

  async getComments(taskKey: string): Promise<Comment[]> {
    const comments = await this.fetchRawComments(taskKey);
    const filtered = comments.filter((c) => !isDevInternCommentText(c.body));

    const filteredCount = comments.length - filtered.length;
    if (filteredCount > 0) {
      console.log(`🔍 Filtered out ${filteredCount} @devintern/code comment(s) from ${taskKey}`);
    }

    return filtered.map((c) => ({
      id: c.id,
      author: c.user?.name || "Unknown",
      body: c.body,
      created: c.createdAt,
      updated: c.updatedAt,
    }));
  }

  /** Inverse `blocks` relations; each carries the blocker's workflow state. */
  async getBlockers(taskKey: string): Promise<TaskBlocker[]> {
    const blockers = await this.linearClient.getIssueBlockers(taskKey);
    return blockers.map(({ identifier, done, status }) => ({
      key: identifier,
      ...(done !== undefined ? { done } : {}),
      ...(status ? { status } : {}),
    }));
  }

  async transitionStatus(taskKey: string, statusName: string): Promise<void> {
    const issue = await this.requireIssue(taskKey);
    if (!issue.team) {
      throw new TaskTrackerError(`Cannot resolve team for ${taskKey} to look up workflow states.`);
    }

    const states = await this.linearClient.getWorkflowStates(issue.team.id);
    const target = states.find((s) => s.name.toLowerCase() === statusName.toLowerCase());

    if (!target) {
      const available = states.map((s) => s.name).join(", ");
      throw new TaskTrackerError(
        `Workflow state "${statusName}" not found for team ${issue.team.key}. Available states: ${available}`,
      );
    }

    await this.linearClient.updateIssueState(issue.id, target.id);
  }

  /** The team's `started` state with the lowest position. */
  async transitionToStarted(taskKey: string): Promise<string | null> {
    const issue = await this.requireIssue(taskKey);
    if (SETTLED_STATE_TYPES.has(issue.state?.type ?? "")) return null;
    if (!issue.team) {
      throw new TaskTrackerError(`Cannot resolve team for ${taskKey} to look up workflow states.`);
    }

    const states = await this.linearClient.getWorkflowStates(issue.team.id);
    const [target] = states
      .filter((s) => s.type === "started")
      .sort((a, b) => a.position - b.position);
    if (!target) {
      throw new TaskTrackerError(`Team ${issue.team.key} has no workflow state of type "started".`);
    }

    await this.linearClient.updateIssueState(issue.id, target.id);
    return target.name;
  }

  async linkPullRequest(taskKey: string, link: { url: string; title: string }): Promise<void> {
    const issueId = await this.requireIssueId(taskKey);
    await this.linearClient.attachPullRequest(issueId, link);
  }

  extractDescriptionText(task: Task): string {
    return (task.raw as LinearIssueDetail).description || "";
  }

  // ------------------------------------------------------------------
  // Related work
  // ------------------------------------------------------------------

  extractLinkedResources(task: Task): LinkedResource[] {
    const issue = task.raw as LinearIssueDetail;
    const resources: LinkedResource[] = [];

    const urlRegex = /(https?:\/\/[^\s)]+)/g;
    const description = issue.description || "";
    let match: RegExpExecArray | null;
    while ((match = urlRegex.exec(description)) !== null) {
      resources.push({
        type: "description_link",
        url: match[1],
        description: match[1],
      });
    }

    for (const attachment of issue.attachments) {
      resources.push({
        type: "attachment_link",
        url: attachment.url,
        description: attachment.title || attachment.url,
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
      // Only uploads are files; other records are links (PRs, designs, ...).
      attachments: (task.raw as LinearIssueDetail).attachments
        .filter((a) => isLinearUploadUrl(a.url))
        .map((a) => ({
          id: a.id,
          filename: a.title || path.basename(new URL(a.url).pathname),
          content: a.url,
        })),
    };
  }

  // ------------------------------------------------------------------
  // Attachments
  // ------------------------------------------------------------------

  /** @returns Map of upload URL to local file path. */
  async downloadAttachments(taskKey: string, outputDir: string): Promise<Map<string, string>> {
    const issue = await this.requireIssue(taskKey);
    const result = new Map<string, string>();

    for (const attachment of issue.attachments) {
      await this.downloadUpload(attachment.url, outputDir, attachment.title, result);
    }

    return result;
  }

  async downloadAttachmentsFromContent(
    htmlContent: string,
    outputDir: string,
    existingMap?: Map<string, string>,
  ): Promise<Map<string, string>> {
    const result = existingMap ?? new Map<string, string>();
    const urls = htmlContent.match(LINEAR_UPLOAD_URL_REGEX) || [];

    for (const url of urls) {
      await this.downloadUpload(url, outputDir, undefined, result);
    }

    return result;
  }

  /**
   * Download a Linear-hosted upload. Linear's upload host requires the API
   * key in the Authorization header, which is never sent anywhere else.
   * Non-uploads, URLs already downloaded, and failed downloads are skipped.
   *
   * @param title - Preferred file name; falls back to the URL's base name.
   * @param downloaded - Map of URL to local path; the saved file is added to it.
   */
  private async downloadUpload(
    url: string,
    outputDir: string,
    title: string | undefined,
    downloaded: Map<string, string>,
  ): Promise<void> {
    if (!isLinearUploadUrl(url) || downloaded.has(url)) return;
    const resolved = resolveAttachmentPath(outputDir, title, path.basename(new URL(url).pathname));
    if (!resolved) return;
    const { filePath } = uniqueAttachmentTarget(resolved, downloaded);
    try {
      const response = await fetchWithPinnedAuth(
        url,
        { Authorization: await this.linearClient.authorizationHeader() },
        (hop) => isLinearUploadUrl(hop.href),
      );
      if (!response.ok) return;
      const buffer = await response.arrayBuffer();
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(filePath, Buffer.from(buffer));
      downloaded.set(url, filePath);
    } catch {
      // Skip attachments that fail to download
    }
  }

  // ------------------------------------------------------------------
  // Comments
  // ------------------------------------------------------------------

  async postComment(
    taskKey: string,
    content: TaskTrackerCommentContent,
  ): Promise<string | undefined> {
    const issueId = await this.requireIssueId(taskKey);
    const posted = await this.linearClient.createComment(issueId, content.body);
    return posted.createdAt;
  }

  async postImplementationComment(
    taskKey: string,
    agentOutput: string,
    taskSummary?: string,
  ): Promise<void> {
    const issueId = await this.requireIssueId(taskKey);
    const body = formatImplementationCommentMarkdown(agentOutput, taskSummary);
    await this.linearClient.createComment(issueId, body);
    console.log(`✅ Successfully posted implementation comment to ${taskKey}`);
  }

  async postClarityComment(taskKey: string, assessment: unknown): Promise<void> {
    const issueId = await this.requireIssueId(taskKey);
    const body = formatClarityAssessmentMarkdown(assessment as ClarityAssessmentLike);
    await this.linearClient.createComment(issueId, body);
    console.log(`✅ Successfully posted clarity assessment to ${taskKey}`);
  }

  async postIncompleteImplementationComment(
    taskKey: string,
    agentOutput: string,
    taskSummary?: string,
  ): Promise<void> {
    const issueId = await this.requireIssueId(taskKey);
    const body = formatIncompleteImplementationCommentMarkdown(agentOutput, taskSummary);
    await this.linearClient.createComment(issueId, body);
    console.log(`✅ Successfully posted incomplete implementation comment to ${taskKey}`);
  }

  async hasIncompleteImplementationMarker(taskKey: string): Promise<boolean> {
    try {
      const comments = await this.fetchRawComments(taskKey);
      return comments.some((c) => isAutomationFailureCommentText(c.body));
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
    const issueId = await this.requireIssueId(taskKey);
    await this.linearClient.createComment(issueId, formatAssessmentFailureMarkdown(failureType));
  }

  // ------------------------------------------------------------------
  // Estimation (native `estimate` field)
  // ------------------------------------------------------------------

  async findEstimationComment(
    taskKey: string,
  ): Promise<{ commentId: string; created: string; updated: string } | null> {
    try {
      const comments = await this.fetchRawComments(taskKey);
      const existing = comments.find((c) => c.body.includes(ESTIMATION_COMMENT_MARKER));
      return existing
        ? {
            commentId: existing.id,
            created: existing.createdAt,
            updated: existing.updatedAt || existing.createdAt,
          }
        : null;
    } catch (error) {
      console.warn(`⚠️  Failed to check for estimation comment on ${taskKey}: ${error}`);
      return null;
    }
  }

  async discoverEstimationField(_taskKey?: string): Promise<string | null> {
    return "estimate";
  }

  async updateEstimation(taskKey: string, _fieldId: string, value: number): Promise<void> {
    const issueId = await this.requireIssueId(taskKey);
    await this.linearClient.updateIssueEstimate(issueId, value);
  }

  async postEstimationComment(taskKey: string, result: unknown): Promise<void> {
    const issueId = await this.requireIssueId(taskKey);
    const body = formatEstimationCommentMarkdown(result as EstimationResultLike);
    await this.linearClient.createComment(issueId, body);
  }

  async updateEstimationComment(
    _taskKey: string,
    commentId: string,
    result: unknown,
  ): Promise<void> {
    const body = formatEstimationCommentMarkdown(result as EstimationResultLike);
    await this.linearClient.updateComment(commentId, body);
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  private async requireIssue(taskKey: string): Promise<LinearIssueDetail> {
    const issue = await this.linearClient.getIssueByIdentifier(taskKey);
    if (!issue) {
      throw new TaskNotFoundError(taskKey);
    }
    return issue;
  }

  private async requireIssueId(taskKey: string): Promise<string> {
    const issueId = await this.linearClient.getIssueIdByIdentifier(taskKey);
    if (!issueId) {
      throw new TaskNotFoundError(taskKey);
    }
    return issueId;
  }

  private async fetchRawComments(taskKey: string): Promise<LinearComment[]> {
    const issueId = await this.requireIssueId(taskKey);
    return this.linearClient.getIssueComments(issueId);
  }

  private normalizeIssue(issue: LinearIssueDetail): Task {
    return {
      key: issue.identifier,
      summary: issue.title,
      description: issue.description || undefined,
      issueType: "Issue",
      status: issue.state?.name || "",
      priority: issue.priorityLabel,
      assignee: issue.assignee?.name,
      reporter: issue.creator?.name || "Unknown",
      created: issue.createdAt,
      updated: issue.updatedAt,
      labels: issue.labels.map((l) => l.name).filter(Boolean),
      components: [],
      fixVersions: [],
      raw: issue,
    };
  }
}
