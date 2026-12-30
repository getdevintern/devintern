/**
 * Jira Cloud REST API v3 client
 *
 * Shared by `@devintern/pm` (issue creation) and `@devintern/code` (workflow automation).
 *
 * API docs:
 * - Create issue: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-post
 * - Get issue: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-get
 * - Edit issue: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-put
 * - Create issue link: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-links/#api-rest-api-3-issuelink-post
 * - Get projects: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-projects/#api-rest-api-3-project-search-get
 * - Get project: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-projects/#api-rest-api-3-project-projectidorkey-get
 */

import { createHash } from "node:crypto";
import type { PullRequestLink } from "./pull-request-link.ts";
import { extractTextFromADF } from "@devintern/text-formatter";
import { textToADF } from "./jira-adf.ts";
import {
  downloadAttachment,
  downloadAttachmentList,
  downloadAttachmentsFromContent,
  uploadAttachment,
} from "./jira-attachments.ts";
import type { AttachmentBudget } from "./attachment-download.ts";
import type { JiraAttachment } from "./jira-attachments.ts";
import type { JiraIssue, JiraIssueAttachment } from "../jira/types.ts";
import {
  parseJiraComments,
  parseJiraCreatedIssue,
  parseJiraIssue,
  parseJiraIssueDetails,
  parseJiraIssueTypes,
  parseJiraLabelPage,
  parseJiraProjects,
  parseJiraSearchResponse,
  parseJiraTransitions,
  parseJiraUser,
} from "./jira-responses.ts";
import { JiraConnection } from "./jira-connection.ts";
import type { JiraClientConfig } from "./jira-connection.ts";
import {
  discoverStoryPointsField,
  findEstimationComment,
  postEstimationComment,
  updateEstimationComment,
  updateStoryPoints,
} from "./jira-estimation.ts";
import type { JiraEstimationCommentInput } from "./jira-estimation.ts";

export type { JiraAttachment } from "./jira-attachments.ts";
export type { JiraClientConfig } from "./jira-connection.ts";

/**
 * Fields requested on enhanced JQL search (`GET /rest/api/3/search/jql`).
 *
 * That endpoint omits `fields` entirely by default (only `id`/`key`/`self`).
 * `updated` is required for worker dedupe; labels and components are used by
 * workspace routing. Keep this list aligned with Jira issue normalization.
 */
export const JIRA_SEARCH_ISSUE_FIELDS = [
  "summary",
  "issuetype",
  "status",
  "priority",
  "assignee",
  "reporter",
  "created",
  "updated",
  "labels",
  "components",
  "fixVersions",
] as const;

export interface JiraStory {
  key: string;
  url: string;
  id: string;
}

export interface JiraTask {
  key: string;
  url: string;
}

export interface JiraIssueDetails {
  key: string;
  summary: string;
  description: string;
  issueType: string;
  status: string;
  url: string;
}

export interface JiraIssueType {
  id: string;
  name: string;
  description?: string | null;
  subtask: boolean;
}

export interface JiraProject {
  id: string;
  key: string;
  name: string;
  projectTypeKey?: string | null;
}

export interface JiraComment {
  id: string;
  body?: unknown;
  renderedBody?: string;
  author: { displayName: string; accountId?: string };
  created: string;
  updated: string;
}

/** Config for the deprecated positional `(baseUrl, email, apiToken)` constructor. */
function legacyConfig(baseUrl: string, email?: string, apiToken?: string): JiraClientConfig {
  if (!email || !apiToken) {
    throw new Error("JiraClient requires baseUrl, email, and apiToken");
  }
  return { baseUrl, email, apiToken };
}

export class JiraClient {
  private readonly connection: JiraConnection;
  private readonly defaultProjectKey?: string;
  private issueTypesCacheByProject = new Map<string, JiraIssueType[]>();
  private projectsCache: JiraProject[] | null = null;

  /**
   * Create a Jira Cloud REST API v3 client.
   *
   * Supports legacy `(baseUrl, email, apiToken)` and config-object construction.
   * Config objects accept either `domain` (PM) or `baseUrl` (code).
   * The legacy positional signature is deprecated; prefer {@link JiraClientConfig}.
   *
   * @param configOrBaseUrl - Jira site URL or structured client config
   * @param email - Atlassian account email (legacy signature only)
   * @param apiToken - API token or `email:token` combined credential (legacy signature only)
   * @throws When the API token is empty
   */
  constructor(baseUrl: string, email: string, apiToken: string);
  constructor(config: JiraClientConfig);
  constructor(configOrBaseUrl: JiraClientConfig | string, email?: string, apiToken?: string) {
    const config =
      typeof configOrBaseUrl === "string"
        ? legacyConfig(configOrBaseUrl, email, apiToken)
        : configOrBaseUrl;
    this.connection = new JiraConnection(config);
    this.defaultProjectKey = config.defaultProjectKey;
  }

  /** Whether requests and operations log diagnostics to the console. */
  get verbose(): boolean {
    return this.connection.verbose;
  }

  set verbose(value: boolean) {
    this.connection.verbose = value;
  }

  /** Site origin URL (e.g. `https://company.atlassian.net`). */
  get baseUrl(): string {
    return this.connection.siteUrl;
  }

  private get siteUrl(): string {
    return this.connection.siteUrl;
  }

  /**
   * Perform an authenticated JIRA REST API request.
   *
   * @param method - HTTP method
   * @param url - API path (appended to base URL)
   * @param body - Optional JSON request body
   * @returns Parsed JSON body, or `null` for 204 responses
   * @throws When the API returns an error or JSON parsing fails
   */
  async jiraApiCall(method: string, url: string, body?: unknown): Promise<unknown> {
    return this.connection.request(method, url, body);
  }

  /**
   * Search issues with JQL using the REST v3 enhanced search endpoint.
   *
   * `GET /rest/api/3/search/jql` returns only `id` / `key` / `self` unless
   * `fields` is set. The worker dedupes ready tasks by `(key, updated)`, so
   * omitting `updated` records an empty stamp and never retriggers after the
   * first attempt — even when the issue is edited later.
   *
   * @param jql - JQL query string
   * @param startAt - Pagination offset
   * @param maxResults - Page size
   * @throws When the search request fails
   */
  async searchIssues(
    jql: string,
    startAt: number = 0,
    maxResults: number = 50,
  ): Promise<{ issues: JiraIssue[]; total: number }> {
    const url = `/rest/api/3/search/jql?jql=${encodeURIComponent(
      jql,
    )}&startAt=${startAt}&maxResults=${maxResults}&fields=${encodeURIComponent(
      JIRA_SEARCH_ISSUE_FIELDS.join(","),
    )}&expand=names,schema`;

    try {
      const { issues, total, received } = parseJiraSearchResponse(
        await this.jiraApiCall("GET", url),
      );
      if (this.verbose) {
        console.log(`🔍 Found ${received.count} issues (${received.total} total)`);
      }

      return { issues, total };
    } catch (error) {
      if (this.verbose) {
        console.error("Failed to search issues:", error);
      }
      // Surface the underlying failure (HTTP status/body, DNS, TLS, ...) instead of
      // collapsing every cause into the same JQL-only message. Jira may echo the
      // JQL back in its error body, so keep the query in the message exactly once.
      const causeMessage = error instanceof Error ? error.message : String(error);
      const details =
        causeMessage.length === 0
          ? jql
          : causeMessage.includes(jql)
            ? causeMessage
            : `${jql}: ${causeMessage}`;
      throw new Error(`Failed to search issues with JQL: ${details}`, { cause: error });
    }
  }

  /**
   * Fetch a single JIRA issue with rendered fields when available.
   *
   * @param issueKey - Issue key (e.g. `PROJ-123`)
   * @throws When authentication fails or the issue cannot be loaded
   */
  async getIssue(issueKey: string): Promise<JiraIssue> {
    if (this.verbose) {
      console.log(`🔍 Attempting to fetch issue: ${issueKey}`);
      console.log(`📡 JIRA Base URL: ${this.baseUrl}`);
      console.log(this.connection.describeAuth());
    }

    // Test authentication by making a simple request first
    if (this.verbose) {
      console.log(`🔐 Testing authentication...`);
    }
    try {
      const authTest = parseJiraUser(await this.jiraApiCall("GET", "/rest/api/3/myself"));
      if (this.verbose) {
        console.log(
          `✅ Authentication successful - logged in as: ${authTest.displayName} (${authTest.emailAddress})`,
        );
      }
    } catch (authError) {
      if (this.verbose) {
        console.log(`❌ Authentication test failed: ${authError}`);
      }
      throw authError;
    }

    try {
      if (this.verbose) {
        console.log(`⏳ Making request to JIRA API...`);
      }
      return await this.fetchIssue(issueKey);
    } catch (error) {
      if (this.verbose) {
        console.error(`❌ Error fetching issue ${issueKey}:`, error);
      }
      throw error;
    }
  }

  /** Load an issue, retrying without `expand` when the response has no fields. */
  private async fetchIssue(issueKey: string): Promise<JiraIssue> {
    // Use a simpler expand parameter to ensure we get the essential fields
    const response = await this.jiraApiCall(
      "GET",
      `/rest/api/3/issue/${issueKey}?expand=renderedFields`,
    );
    const issue = parseJiraIssue(response);
    if (!issue) throw new Error(`Unexpected Jira response for issue ${issueKey}`);

    if (this.verbose) {
      console.log(`✅ Successfully fetched issue ${issueKey}`);
      console.log(`📝 Issue summary: ${issue.fields?.summary || "No summary"}`);
      console.log(`🔍 Response keys: ${Object.keys(issue)}`);
      console.log(`🔍 Has fields: ${!!issue.fields}`);
      if (issue.fields) {
        console.log(`🔍 Fields keys: ${Object.keys(issue.fields)}`);
      } else {
        console.log(
          `⚠️  No fields found in response, this might indicate an API issue or permissions problem`,
        );
        console.log(`🔍 Full response structure:`, JSON.stringify(response, null, 2));
      }
    }

    // If fields is missing, try a fallback request without expand
    if (!issue.fields) {
      if (this.verbose) {
        console.log(`🔄 Retrying without expand parameter...`);
      }
      const fallback = parseJiraIssue(
        await this.jiraApiCall("GET", `/rest/api/3/issue/${issueKey}`),
      );
      if (!fallback) throw new Error(`Unexpected Jira response for issue ${issueKey}`);
      if (this.verbose) {
        console.log(`🔍 Fallback response has fields: ${!!fallback.fields}`);
      }
      if (fallback.fields) {
        // Add renderedFields manually if needed
        fallback.renderedFields = issue.renderedFields || {};
        return fallback;
      }
    }

    return issue;
  }

  /**
   * Fetch issue comments.
   *
   * @param issueKey - Issue key
   * @returns Comment list (empty on failure)
   */
  async getIssueComments(issueKey: string): Promise<JiraComment[]> {
    try {
      const response = await this.jiraApiCall(
        "GET",
        `/rest/api/3/issue/${issueKey}/comment?expand=renderedBody`,
      );

      if (!response) {
        if (this.verbose) {
          console.log(`No comments found for ${issueKey} (empty response)`);
        }
        return [];
      }

      if (typeof response !== "object") {
        if (this.verbose) {
          console.warn(
            `Unexpected response type when fetching comments for ${issueKey}: ${typeof response}`,
          );
        }
        return [];
      }

      return parseJiraComments(response);
    } catch (error) {
      if (this.verbose) {
        console.warn(`Failed to fetch comments for ${issueKey}: ${error}`);
      }
      return [];
    }
  }

  /**
   * List attachment metadata for an issue.
   *
   * @param issueKey - Issue key
   * @returns Attachment objects from issue fields
   */
  async getIssueAttachments(issueKey: string): Promise<JiraIssueAttachment[]> {
    try {
      const issue = await this.getIssue(issueKey);
      const attachments = issue.fields.attachment || [];
      return attachments.filter((attachment) => typeof attachment === "object" && attachment);
    } catch (error) {
      if (this.verbose) {
        console.warn(`Failed to fetch attachments for ${issueKey}: ${error}`);
      }
      return [];
    }
  }

  /**
   * Upload a local file as an attachment on a Jira issue.
   *
   * @param issueKey - Issue key (e.g. `PROJ-123`).
   * @param filePath - Absolute path to the local file.
   * @param options - Optional filename / MIME overrides.
   * @throws When the upload request fails.
   */
  async uploadAttachment(
    issueKey: string,
    filePath: string,
    options?: { filename?: string; mimeType?: string },
  ): Promise<void> {
    return uploadAttachment(this.connection, issueKey, filePath, options);
  }

  /**
   * Download a JIRA attachment to a local directory.
   *
   * @param attachment - Attachment metadata from JIRA
   * @param outputDir - Directory to save the file
   * @returns Absolute path to the downloaded file
   * @throws When download or write fails
   */
  async downloadAttachment(attachment: JiraAttachment, outputDir: string): Promise<string> {
    return downloadAttachment(this.connection, attachment, outputDir);
  }

  /**
   * Download all attachments on an issue to local paths.
   *
   * @param issueKey - Issue key
   * @param outputDir - Target directory for downloads
   * @param budget - Limits shared by the downloads of a run
   * @returns Map of JIRA content URL to local file path
   */
  async downloadIssueAttachments(
    issueKey: string,
    outputDir: string,
    budget?: AttachmentBudget,
  ): Promise<Map<string, string>> {
    try {
      const attachments = await this.getIssueAttachments(issueKey);
      return await downloadAttachmentList(
        this.connection,
        issueKey,
        attachments,
        outputDir,
        budget,
      );
    } catch (error) {
      if (this.verbose) {
        console.warn(`Failed to download attachments for ${issueKey}: ${error}`);
      }
      return new Map<string, string>();
    }
  }

  /**
   * Download attachments referenced by URLs embedded in HTML content.
   *
   * @param htmlContent - HTML containing `/rest/api/.../attachment/content/` links
   * @param outputDir - Directory for downloaded files
   * @param existingMap - Optional map to merge new downloads into
   */
  async downloadAttachmentsFromContent(
    htmlContent: string,
    outputDir: string,
    existingMap?: Map<string, string>,
    budget?: AttachmentBudget,
  ): Promise<Map<string, string>> {
    return downloadAttachmentsFromContent(
      this.connection,
      htmlContent,
      outputDir,
      existingMap,
      budget,
    );
  }

  /**
   * Show a pull request in the issue's web links. The `globalId` comes from the
   * URL, so Jira updates the existing link instead of adding another one.
   *
   * @throws When the Jira API request fails.
   */
  async linkPullRequest(issueKey: string, link: PullRequestLink): Promise<void> {
    // Jira caps `globalId` and `title` at 255 characters.
    const globalId =
      link.url.length <= 255 ? link.url : createHash("sha256").update(link.url).digest("hex");
    await this.jiraApiCall("POST", `/rest/api/3/issue/${issueKey}/remotelink`, {
      globalId,
      object: { url: link.url, title: link.title.slice(0, 255) },
    });
  }

  /**
   * Post a plain-text comment to a JIRA issue.
   *
   * @param issueKey - Issue key
   * @param comment - Comment body (converted to simple ADF)
   * @throws When the API request fails
   */
  async postComment(issueKey: string, comment: string): Promise<void> {
    try {
      if (this.verbose) {
        console.log(`💬 Posting comment to issue ${issueKey}...`);
      }

      const commentBody = {
        body: {
          type: "doc",
          version: 1,
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: comment,
                },
              ],
            },
          ],
        },
      };

      await this.jiraApiCall("POST", `/rest/api/3/issue/${issueKey}/comment`, commentBody);
      if (this.verbose) {
        console.log(`✅ Successfully posted comment to ${issueKey}`);
      }
    } catch (error) {
      if (this.verbose) {
        console.warn(`Failed to post comment to ${issueKey}: ${error}`);
      }
      throw error;
    }
  }

  /**
   * Post a comment with pre-built ADF content nodes.
   *
   * @param issueKey - Issue key
   * @param content - ADF block nodes for the comment body
   * @throws When the API request fails
   */
  async postCommentADF(issueKey: string, content: unknown[]): Promise<void> {
    try {
      if (this.verbose) {
        console.log(`💬 Posting ADF comment to issue ${issueKey}...`);
      }

      await this.jiraApiCall("POST", `/rest/api/3/issue/${issueKey}/comment`, {
        body: {
          type: "doc",
          version: 1,
          content,
        },
      });

      if (this.verbose) {
        console.log(`✅ Successfully posted ADF comment to ${issueKey}`);
      }
    } catch (error) {
      if (this.verbose) {
        console.warn(`Failed to post ADF comment to ${issueKey}: ${error}`);
      }
      throw error;
    }
  }

  /**
   * Transition an issue to a named workflow status.
   *
   * @param issueKey - Issue key
   * @param statusName - Target status name (case-insensitive match)
   * @throws When the transition is unavailable or the API fails
   */
  async transitionIssue(issueKey: string, statusName: string): Promise<void> {
    try {
      if (this.verbose) {
        console.log(`🔄 Transitioning ${issueKey} to "${statusName}"...`);
      }

      // First, get available transitions for the issue
      const transitions = parseJiraTransitions(
        await this.jiraApiCall("GET", `/rest/api/3/issue/${issueKey}/transitions`),
        issueKey,
      );

      // Find the transition that matches the desired status
      const targetTransition = transitions.find(
        (transition) => transition.to.name.toLowerCase() === statusName.toLowerCase(),
      );

      if (!targetTransition) {
        const availableStatuses = transitions.map((t) => t.to.name).join(", ");
        throw new Error(
          `Status "${statusName}" not available for ${issueKey}. Available: ${availableStatuses}`,
        );
      }

      // Perform the transition
      const transitionBody = {
        transition: {
          id: targetTransition.id,
        },
      };

      await this.jiraApiCall("POST", `/rest/api/3/issue/${issueKey}/transitions`, transitionBody);
      if (this.verbose) {
        console.log(`✅ Successfully transitioned ${issueKey} to "${statusName}"`);
      }
    } catch (error) {
      if (this.verbose) {
        console.warn(`Failed to transition ${issueKey} to "${statusName}": ${error}`);
      }
      throw error;
    }
  }

  /**
   * Find an existing automated story-points estimation comment on an issue.
   *
   * @param issueKey - Issue key
   * @returns Comment id and created timestamp, or `null`
   */
  async findEstimationComment(
    issueKey: string,
  ): Promise<{ commentId: string; created: string; updated: string } | null> {
    return findEstimationComment(this, issueKey);
  }

  /**
   * Resolve the editable story points field for an issue (via editmeta when possible).
   *
   * @param issueKey - Optional issue key to inspect edit screen fields
   * @returns Custom field id, or `null` when none found
   */
  async discoverStoryPointsField(issueKey?: string): Promise<string | null> {
    return discoverStoryPointsField(this, issueKey);
  }

  /**
   * Set story points on an issue, trying alternate candidate fields on failure.
   *
   * @param issueKey - Issue key
   * @param fieldId - Primary custom field id
   * @param points - Story point value
   * @throws When no candidate field is editable for the issue
   */
  async updateStoryPoints(issueKey: string, fieldId: string, points: number): Promise<void> {
    return updateStoryPoints(this, issueKey, fieldId, points);
  }

  /**
   * Post a new automated story-points estimation comment.
   *
   * @param issueKey - Issue key
   * @param result - Estimation payload from the agent
   * @throws When the API request fails
   */
  async postEstimationComment(issueKey: string, result: JiraEstimationCommentInput): Promise<void> {
    return postEstimationComment(this, issueKey, result);
  }

  /**
   * Update an existing automated story-points estimation comment in place.
   *
   * @param issueKey - Issue key
   * @param commentId - Existing comment id
   * @param result - Updated estimation payload
   * @throws When the API request fails
   */
  async updateEstimationComment(
    issueKey: string,
    commentId: string,
    result: JiraEstimationCommentInput,
  ): Promise<void> {
    return updateEstimationComment(this, issueKey, commentId, result);
  }

  /**
   * Create a Jira issue with ADF description.
   *
   * @param summary - Issue title.
   * @param description - Plain text or markdown body (converted to ADF).
   * @param issueType - Issue type name (default `Story`).
   * @param projectKey - Optional project key override.
   * @returns Created issue key, internal ID, and browse URL.
   * @throws When the Jira API request fails or no project key is configured.
   */
  async createStory(
    summary: string,
    description: string,
    issueType: string = "Story",
    projectKey?: string,
  ): Promise<JiraStory> {
    if (!this.defaultProjectKey && !projectKey) {
      throw new Error("defaultProjectKey is required to create Jira issues");
    }

    const descriptionADF = textToADF(description);
    const issueData = {
      fields: {
        project: {
          key: projectKey || this.defaultProjectKey,
        },
        summary,
        description: descriptionADF,
        issuetype: {
          name: issueType,
        },
      },
    };

    const result = parseJiraCreatedIssue(
      await this.jiraApiCall("POST", "/rest/api/3/issue", issueData),
    );

    return {
      key: result.key,
      id: result.id,
      url: `${this.siteUrl}/browse/${result.key}`,
    };
  }

  /**
   * Create a Jira subtask linked to a parent issue.
   *
   * @param parentKey - Parent issue key.
   * @param summary - Subtask title.
   * @param description - Optional subtask body (converted to ADF).
   * @param projectKey - Optional project key override.
   * @returns Created subtask key and browse URL.
   * @throws When the Jira API request fails or no project key is configured.
   */
  async createSubtask(
    parentKey: string,
    summary: string,
    description?: string,
    projectKey?: string,
  ): Promise<JiraTask> {
    if (!this.defaultProjectKey && !projectKey) {
      throw new Error("defaultProjectKey is required to create Jira subtasks");
    }

    const descriptionADF = description ? textToADF(description) : undefined;
    const issueData = {
      fields: {
        project: {
          key: projectKey || this.defaultProjectKey,
        },
        parent: {
          key: parentKey,
        },
        summary,
        description: descriptionADF,
        issuetype: {
          name: "Subtask",
        },
      },
    };

    const result = parseJiraCreatedIssue(
      await this.jiraApiCall("POST", "/rest/api/3/issue", issueData),
    );

    return {
      key: result.key,
      url: `${this.siteUrl}/browse/${result.key}`,
    };
  }

  /**
   * Create a directional link between two issues.
   *
   * @param inwardIssue - Inward linked issue key.
   * @param outwardIssue - Outward linked issue key.
   * @param linkType - Jira link type name (default `Relates`).
   * @throws When the Jira API request fails.
   */
  async linkIssues(
    inwardIssue: string,
    outwardIssue: string,
    linkType: string = "Relates",
  ): Promise<void> {
    await this.jiraApiCall("POST", "/rest/api/3/issueLink", {
      type: {
        name: linkType,
      },
      inwardIssue: {
        key: inwardIssue,
      },
      outwardIssue: {
        key: outwardIssue,
      },
    });
  }

  /**
   * Attach a story to an epic by setting the issue parent field.
   *
   * @param storyKey - Child issue key.
   * @param epicKey - Epic issue key.
   * @throws When the Jira API request fails.
   */
  async linkToEpic(storyKey: string, epicKey: string): Promise<void> {
    await this.jiraApiCall("PUT", `/rest/api/3/issue/${storyKey}`, {
      fields: {
        parent: {
          key: epicKey,
        },
      },
    });
  }

  /**
   * Fetch issue details and flatten ADF description to plain text.
   *
   * @param issueKey - Issue key or ID.
   * @returns Summary, description, type, status, and URL.
   * @throws When the Jira API request fails.
   */
  async getIssueDetails(issueKey: string): Promise<JiraIssueDetails> {
    const result = parseJiraIssueDetails(
      await this.jiraApiCall(
        "GET",
        `/rest/api/3/issue/${issueKey}?fields=summary,description,issuetype,status`,
      ),
    );

    const description = result.fields.description
      ? extractTextFromADF(result.fields.description, { arrayJoinWith: " " })
      : "";

    return {
      key: result.key,
      summary: result.fields.summary,
      description,
      issueType: result.fields.issuetype.name,
      status: result.fields.status.name,
      url: `${this.siteUrl}/browse/${result.key}`,
    };
  }

  /**
   * Verify the configured credentials with `GET /rest/api/3/myself`.
   *
   * Unlike project listing, this endpoint answers 401 for a bad token; Jira
   * Cloud treats bad basic-auth as anonymous on other endpoints and returns an
   * empty 200.
   *
   * @returns The authenticated user's display name when Jira provides one.
   * @throws When the credentials are rejected or the request fails.
   */
  async verifyCredentials(): Promise<{ displayName?: string }> {
    const me = parseJiraUser(await this.jiraApiCall("GET", "/rest/api/3/myself"));
    return { displayName: me.displayName };
  }

  /**
   * List projects visible to the authenticated user (cached after first call).
   *
   * @returns Up to 100 accessible projects.
   * @throws When the Jira API request fails.
   */
  async getProjects(): Promise<JiraProject[]> {
    if (this.projectsCache) {
      return this.projectsCache;
    }

    const projects: JiraProject[] = parseJiraProjects(
      await this.jiraApiCall("GET", "/rest/api/3/project/search?maxResults=100"),
    );

    this.projectsCache = projects;
    return projects;
  }

  /**
   * List non-subtask issue types for a project (cached per project key).
   *
   * @param projectKey - Optional project key; defaults to configured project.
   * @returns Issue type metadata for the project.
   * @throws When the Jira API request fails or no project key is available.
   */
  async getIssueTypes(projectKey?: string): Promise<JiraIssueType[]> {
    const targetProjectKey = projectKey || this.defaultProjectKey;
    if (!targetProjectKey) {
      throw new Error("projectKey or defaultProjectKey is required to list issue types");
    }

    const cached = this.issueTypesCacheByProject.get(targetProjectKey);
    if (cached) {
      return cached;
    }

    const issueTypes: JiraIssueType[] = parseJiraIssueTypes(
      await this.jiraApiCall("GET", `/rest/api/3/project/${targetProjectKey}`),
    ).filter((type) => !type.subtask);

    this.issueTypesCacheByProject.set(targetProjectKey, issueTypes);
    return issueTypes;
  }

  /**
   * List existing global Jira labels (paginated until exhausted or cap reached).
   *
   * Soft-capped at {@link maxLabels} (default 500) so pickers stay bounded.
   * When `truncated` is true, more labels may exist beyond the returned set —
   * create-time validation should page without a cap (or look up selected
   * names) instead of treating missing ids as unknown.
   *
   * @param maxLabels - Soft upper bound on labels returned (default 500).
   * @returns Label names plus whether the soft cap truncated the catalog.
   * @throws When the Jira API request fails.
   */
  async getLabels(maxLabels: number = 500): Promise<{ labels: string[]; truncated: boolean }> {
    const labels: string[] = [];
    let startAt = 0;
    const pageSize = 100;
    let truncated = false;

    while (labels.length < maxLabels) {
      const maxResults = Math.min(pageSize, maxLabels - labels.length);
      const page = parseJiraLabelPage(
        await this.jiraApiCall(
          "GET",
          `/rest/api/3/label?startAt=${startAt}&maxResults=${maxResults}`,
        ),
      );
      labels.push(...page.labels);
      if (page.isLast || page.received === 0) {
        break;
      }
      startAt += page.received;
      if (labels.length >= maxLabels) {
        truncated = true;
        break;
      }
    }

    // Guard against APIs returning more than maxResults (or any overshoot):
    // slicing must still report truncated so callers exhaust before Unknown.
    return {
      labels: labels.slice(0, maxLabels),
      truncated: truncated || labels.length > maxLabels,
    };
  }

  /**
   * Replace labels on an issue with the given set of existing label names.
   *
   * @param issueKey - Target issue key.
   * @param labels - Label names to set (empty clears all labels).
   * @throws When the Jira API request fails.
   */
  async setLabels(issueKey: string, labels: string[]): Promise<void> {
    await this.jiraApiCall("PUT", `/rest/api/3/issue/${issueKey}`, {
      fields: { labels },
    });
  }
}
