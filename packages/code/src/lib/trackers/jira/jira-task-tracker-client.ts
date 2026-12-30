/**
 * JIRA implementation of the platform-agnostic {@link TaskTrackerClient}.
 *
 * Delegates HTTP calls to the shared {@link JiraClient} from `@devintern/task-trackers`
 * and uses shared JIRA issue utilities plus code-specific comment formatters.
 */

import {
  JiraClient as BaseJiraClient,
  convertADFToMarkdown,
  extractIssueBlockers,
  extractLinkedResources,
  extractTextFromADF,
  formatIssueDetails,
  getRelatedWorkItems,
  parseJiraIssue,
} from "@devintern/task-trackers";
import type {
  AttachmentBudget,
  JiraClientAuth,
  JiraIssue,
  PullRequestLink,
} from "@devintern/task-trackers";
import { markdownToADFContent } from "@devintern/text-formatter";
import { z } from "zod";
import {
  isAutomationFailureCommentText,
  isDevInternCommentText,
} from "../shared/markdown-comment-formatter";
import type {
  Comment,
  DetailedRelatedIssue,
  FormattedTaskDetails,
  LinkedResource,
  Task,
  TaskTrackerCommentContent,
} from "../../../types/task-tracker";
import type { TaskBlocker, TaskTrackerClient } from "../client";
import { JiraFormatter } from "./jira-formatter";

/** The estimate handed to the comment builder through the tracker-neutral interface. */
const estimationResultSchema = z.object({
  storyPoints: z.number(),
  confidence: z.enum(["high", "medium", "low"]),
  implementationConfidence: z.number().optional().catch(undefined),
  reasoning: z.string().catch(""),
  // Elements are unchecked agent JSON and reach the ADF as received.
  risks: z.array(z.unknown()).catch([]),
  unclearAreas: z.array(z.unknown()).catch([]),
  summary: z.string().catch(""),
});

export class JiraTaskTrackerClient implements TaskTrackerClient {
  private jiraClient: BaseJiraClient;

  /** Backward-compatible API delegate for tests that mock at the HTTP layer. */
  jiraApiCall = async (method: string, url: string, body?: unknown): Promise<unknown> => {
    return this.jiraClient.jiraApiCall(method, url, body);
  };

  constructor(auth: JiraClientAuth);
  constructor(baseUrl: string, email: string, apiToken: string);
  constructor(authOrBaseUrl: JiraClientAuth | string, email?: string, apiToken?: string) {
    this.jiraClient =
      typeof authOrBaseUrl === "string"
        ? new BaseJiraClient(authOrBaseUrl, email ?? "", apiToken ?? "")
        : "getAccessToken" in authOrBaseUrl
          ? new BaseJiraClient(authOrBaseUrl)
          : new BaseJiraClient(authOrBaseUrl.baseUrl, authOrBaseUrl.email, authOrBaseUrl.apiToken);

    // Set up a mockable jiraApiCall proxy. When tests override
    // `client.jiraApiCall`, the internal BaseJiraClient also routes
    // through the override so that all higher-level methods use the mock.
    const originalInternal = this.jiraClient.jiraApiCall.bind(this.jiraClient);
    const defaultDelegate = this.jiraApiCall;

    this.jiraClient.jiraApiCall = async (
      method: string,
      url: string,
      body?: unknown,
    ): Promise<unknown> => {
      if (this.jiraApiCall !== defaultDelegate) {
        return this.jiraApiCall(method, url, body);
      }
      return originalInternal(method, url, body);
    };
  }

  // ------------------------------------------------------------------
  // Core task operations
  // ------------------------------------------------------------------

  async getTask(taskKey: string): Promise<Task> {
    const issue = await this.jiraClient.getIssue(taskKey);
    return this.normalizeIssue(issue);
  }

  async searchTasks(query: string): Promise<{ tasks: Task[]; total: number }> {
    const result = await this.jiraClient.searchIssues(query);
    return {
      tasks: result.issues.map((issue) => this.normalizeIssue(issue)),
      total: result.total,
    };
  }

  async getComments(taskKey: string): Promise<Comment[]> {
    const allComments = await this.jiraClient.getIssueComments(taskKey);
    const filtered = allComments.filter((comment) => !this.isDevInternComment(comment));

    const filteredCount = allComments.length - filtered.length;
    if (filteredCount > 0) {
      console.log(`🔍 Filtered out ${filteredCount} @devintern/code comment(s) from ${taskKey}`);
    }

    return filtered.map((comment) => ({
      id: comment.id || "unknown",
      author: comment.author?.displayName || "Unknown",
      body: comment.body,
      renderedBody: comment.renderedBody,
      created: comment.created || "",
      updated: comment.updated || "",
    }));
  }

  async transitionStatus(taskKey: string, statusName: string): Promise<void> {
    await this.jiraClient.transitionIssue(taskKey, statusName);
  }

  extractDescriptionText(task: Task): string {
    const issue = task.raw as JiraIssue;
    // This value is persisted as the ticket's identity in actioned/retry state
    // (actioned-state.ts, retry-gate.ts), so keep the historical plain-text
    // form. Changing it would re-trigger already-actioned tickets on upgrade.
    return extractTextFromADF(
      issue.fields?.description as Parameters<typeof extractTextFromADF>[0],
    );
  }

  extractDescriptionMarkdown(task: Task): string {
    const issue = task.raw as JiraIssue;
    // Keep headings (`## Execution preferences`) and code fences so the
    // preference parser can tell a real section from a pasted code sample.
    // ADF's flattened text output loses both.
    return convertADFToMarkdown(issue.fields?.description);
  }

  // ------------------------------------------------------------------
  // Related work
  // ------------------------------------------------------------------

  extractLinkedResources(task: Task): LinkedResource[] {
    const issue = task.raw as JiraIssue;
    return extractLinkedResources(issue);
  }

  /** Inward "Blocks" links ("is blocked by"); each link carries the blocker's status. */
  async getBlockers(taskKey: string): Promise<TaskBlocker[]> {
    const issue = await this.jiraApiCall(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(taskKey)}?fields=issuelinks`,
    );
    const parsed = parseJiraIssue(issue);
    return parsed ? extractIssueBlockers(parsed) : [];
  }

  async getRelatedWorkItems(task: Task): Promise<DetailedRelatedIssue[]> {
    const issue = task.raw as JiraIssue;
    return getRelatedWorkItems(issue, async (key) => this.jiraClient.getIssue(key));
  }

  formatTaskDetails(
    task: Task,
    comments: Comment[],
    linkedResources: LinkedResource[],
    relatedIssues: DetailedRelatedIssue[],
  ): FormattedTaskDetails {
    const issue = task.raw as JiraIssue;
    return formatIssueDetails(issue, comments, linkedResources, relatedIssues);
  }

  // ------------------------------------------------------------------
  // Attachments
  // ------------------------------------------------------------------

  async downloadAttachments(
    taskKey: string,
    outputDir: string,
    budget?: AttachmentBudget,
  ): Promise<Map<string, string>> {
    return this.jiraClient.downloadIssueAttachments(taskKey, outputDir, budget);
  }

  async downloadAttachmentsFromContent(
    htmlContent: string,
    outputDir: string,
    existingMap?: Map<string, string>,
    budget?: AttachmentBudget,
  ): Promise<Map<string, string>> {
    return this.jiraClient.downloadAttachmentsFromContent(
      htmlContent,
      outputDir,
      existingMap,
      budget,
    );
  }

  // ------------------------------------------------------------------
  // Comments
  // ------------------------------------------------------------------

  async linkPullRequest(taskKey: string, link: PullRequestLink): Promise<void> {
    await this.jiraClient.linkPullRequest(taskKey, link);
  }

  async postComment(taskKey: string, content: TaskTrackerCommentContent): Promise<void> {
    if (content.format === "markdown") {
      // Jira renders comments as ADF, so raw markdown would appear as
      // literal `**bold**` / backtick text. Convert before posting.
      await this.jiraClient.postCommentADF(
        taskKey,
        markdownToADFContent(content.body, { includeTables: true }),
      );
      return;
    }
    await this.jiraClient.postComment(taskKey, content.body);
  }

  async postImplementationComment(
    taskKey: string,
    agentOutput: string,
    taskSummary?: string,
  ): Promise<void> {
    const content = JiraFormatter.createImplementationCommentADF(agentOutput, taskSummary);
    await this.jiraClient.postCommentADF(taskKey, content);
    console.log(`✅ Successfully posted implementation comment to ${taskKey}`);
  }

  async postClarityComment(taskKey: string, assessment: unknown): Promise<void> {
    const content = JiraFormatter.createClarityAssessmentADF(assessment);
    await this.jiraClient.postCommentADF(taskKey, content);
    console.log(`✅ Successfully posted clarity assessment to ${taskKey}`);
  }

  async postIncompleteImplementationComment(
    taskKey: string,
    agentOutput: string,
    taskSummary?: string,
  ): Promise<void> {
    const content = JiraFormatter.createIncompleteImplementationCommentADF(
      agentOutput,
      taskSummary,
    );
    await this.jiraClient.postCommentADF(taskKey, content);
    console.log(`✅ Successfully posted incomplete implementation comment to ${taskKey}`);
  }

  async hasIncompleteImplementationMarker(taskKey: string): Promise<boolean> {
    try {
      const comments = await this.jiraClient.getIssueComments(taskKey);
      return comments.some((comment) => this.isIncompleteImplementationComment(comment));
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
    const content = JiraFormatter.createAssessmentFailureADF(failureType);
    await this.jiraClient.postCommentADF(taskKey, content);
  }

  // ------------------------------------------------------------------
  // Estimation
  // ------------------------------------------------------------------

  async findEstimationComment(
    taskKey: string,
  ): Promise<{ commentId: string; created: string; updated: string } | null> {
    return this.jiraClient.findEstimationComment(taskKey);
  }

  async discoverEstimationField(taskKey?: string): Promise<string | null> {
    return this.jiraClient.discoverStoryPointsField(taskKey);
  }

  async updateEstimation(taskKey: string, fieldId: string, value: number): Promise<void> {
    await this.jiraClient.updateStoryPoints(taskKey, fieldId, value);
  }

  async postEstimationComment(taskKey: string, result: unknown): Promise<void> {
    await this.jiraClient.postEstimationComment(taskKey, estimationResultSchema.parse(result));
  }

  async updateEstimationComment(
    taskKey: string,
    commentId: string,
    result: unknown,
  ): Promise<void> {
    await this.jiraClient.updateEstimationComment(
      taskKey,
      commentId,
      estimationResultSchema.parse(result),
    );
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  private normalizeIssue(issue: JiraIssue): Task {
    const fields: Partial<JiraIssue["fields"]> = issue.fields || {};
    return {
      key: issue.key || "Unknown",
      summary: fields.summary || "No summary",
      description: fields.description,
      renderedDescription: issue.renderedFields?.description,
      issueType: fields.issuetype?.name || "Unknown",
      status: fields.status?.name || "Unknown",
      priority: fields.priority?.name,
      assignee: fields.assignee?.displayName,
      reporter: fields.reporter?.displayName || "Unknown",
      created: fields.created || "",
      updated: fields.updated || "",
      labels: fields.labels || [],
      components: fields.components?.map((c) => c?.name || "Unknown") || [],
      fixVersions: fields.fixVersions?.map((v) => v?.name || "Unknown") || [],
      raw: issue,
    };
  }

  private isDevInternComment(comment: { body?: unknown; renderedBody?: string }): boolean {
    return isDevInternCommentText(JiraTaskTrackerClient.commentText(comment));
  }

  private isIncompleteImplementationComment(comment: {
    body?: unknown;
    renderedBody?: string;
  }): boolean {
    return isAutomationFailureCommentText(JiraTaskTrackerClient.commentText(comment));
  }

  private static commentText(comment: { body?: unknown; renderedBody?: string }): string {
    if (comment.renderedBody) {
      return comment.renderedBody;
    }
    if (typeof comment.body === "string" && comment.body.length > 0) {
      return comment.body;
    }
    if (comment.body && typeof comment.body === "object" && "content" in comment.body) {
      return JSON.stringify(comment.body);
    }
    return "";
  }
}
