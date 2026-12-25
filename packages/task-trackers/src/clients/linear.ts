/**
 * Linear GraphQL API client
 *
 * API docs:
 * - GraphQL Explorer: https://studio.linear.app/graphql
 * - Authentication: https://linear.app/settings/api (personal API keys)
 * - IssueCreate mutation: https://studio.linear.app/graphql (search: IssueCreateInput)
 * - IssueUpdate mutation: https://studio.linear.app/graphql (search: IssueUpdateInput)
 * - Teams query: https://studio.linear.app/graphql (search: TeamConnection)
 * - Issues query: https://studio.linear.app/graphql (search: IssueFilter)
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fetchWithRetry } from "@devintern/utils";
import type { LinearClientAuth } from "../linear-oauth/resolve.ts";
import {
  createLinearAgentActivity,
  setLinearAgentSessionExternalUrls,
  setLinearAgentSessionPlan,
  isLinearIssueDelegatedToViewer,
  listLinearAgentPrompts,
} from "./linear-agent-session.ts";
import type {
  LinearAgentActivityContent,
  LinearAgentExternalUrl,
  LinearAgentPlanStep,
  LinearAgentPrompt,
} from "./linear-agent-session.ts";
import { attachLinearPullRequest, createLinearAttachment } from "./linear-attachments.ts";
import { mimeTypeFromFilename } from "./mime.ts";

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  url: string;
}

export interface LinearWorkflowState {
  id: string;
  name: string;
  type: string;
  /** Order within the state's type group; lower comes first. */
  position: number;
}

export interface LinearLabel {
  /** Present when listed from the labels API; omitted on issue-detail embeds. */
  id?: string;
  name: string;
}

export interface LinearAttachment {
  id: string;
  title: string;
  url: string;
}

/** An issue that blocks another, from Linear's `blocks` issue relations. */
export interface LinearIssueBlocker {
  /** Human-readable identifier (`ENG-42`). */
  identifier: string;
  /** Workflow state type is `completed` or `canceled`, when returned. */
  done?: boolean;
  /** Workflow state name (`In Progress`), when returned. */
  status?: string;
}

/** Workflow state types that no longer block dependents. */
const LINEAR_DONE_STATE_TYPES = new Set(["completed", "canceled"]);

export interface LinearIssueDetail extends LinearIssue {
  title: string;
  /** Issue body in markdown. */
  description?: string;
  state?: { id: string; name: string; type: string };
  assignee?: { name: string };
  creator?: { name: string };
  priority?: number;
  priorityLabel?: string;
  estimate?: number;
  labels: LinearLabel[];
  createdAt: string;
  updatedAt: string;
  team?: { id: string; key: string };
  attachments: LinearAttachment[];
}

export interface LinearComment {
  id: string;
  /** Comment body in markdown. */
  body: string;
  createdAt: string;
  updatedAt: string;
  user?: { name: string };
}

const ISSUE_DETAIL_FIELDS = `
  id
  identifier
  url
  title
  description
  priority
  priorityLabel
  estimate
  createdAt
  updatedAt
  state { id name type }
  assignee { name }
  creator { name }
  team { id key }
  labels { nodes { name } }
  attachments { nodes { id title url } }
`;

/** Linear returns this when `issue(id:)` cannot resolve a UUID or identifier. */
function isLinearNotFoundError(error: unknown): boolean {
  return error instanceof Error && /entity not found/i.test(error.message);
}

export class LinearClient {
  private auth: LinearClientAuth;
  private fetchImpl?: typeof fetch;
  private baseUrl = "https://api.linear.app/graphql";
  private teamsCache: LinearTeam[] | null = null;
  private issueIdCache = new Map<string, string>();
  private workflowStatesCache = new Map<string, LinearWorkflowState[]>();

  /**
   * Create a Linear GraphQL API client.
   *
   * @param config - A personal API key (`apiKey`) or an OAuth token source
   *   (`getAccessToken`, sent as a Bearer token). `baseUrl`, `fetchImpl` and
   *   `LINEAR_API_URL` are for tests/proxies; production uses Linear's API.
   */
  constructor(config: LinearClientAuth & { baseUrl?: string; fetchImpl?: typeof fetch }) {
    this.auth = config;
    this.fetchImpl = config.fetchImpl;
    this.baseUrl = config.baseUrl ?? process.env.LINEAR_API_URL ?? "https://api.linear.app/graphql";
  }

  /** `Authorization` header value for Linear requests (API and uploads). */
  async authorizationHeader(): Promise<string> {
    return "getAccessToken" in this.auth
      ? `Bearer ${await this.auth.getAccessToken()}`
      : this.auth.apiKey;
  }

  /**
   * The authenticated user and organization. With an `actor=app` OAuth token
   * the user is the app's own user.
   */
  async getViewer(): Promise<{
    id: string;
    organization: { id: string; name: string };
  }> {
    const data = await this.request<{
      viewer: { id: string; organization: { id: string; name: string } };
    }>(`query Viewer { viewer { id organization { id name } } }`);
    return data.viewer;
  }

  /**
   * Post an activity into an Agent Session. Needs the `actor=app` OAuth token
   * of the app the session belongs to.
   *
   * @throws When Linear rejects the activity.
   */
  async createAgentActivity(
    agentSessionId: string,
    content: LinearAgentActivityContent,
  ): Promise<void> {
    await createLinearAgentActivity(this.request.bind(this), agentSessionId, content);
  }

  /**
   * Replace the external links of an Agent Session.
   *
   * @throws When Linear rejects the update.
   */
  async setAgentSessionExternalUrls(
    agentSessionId: string,
    externalUrls: LinearAgentExternalUrl[],
  ): Promise<void> {
    await setLinearAgentSessionExternalUrls(this.request.bind(this), agentSessionId, externalUrls);
  }

  /**
   * Replace the plan of an Agent Session.
   *
   * @throws When Linear rejects the update.
   */
  async setAgentSessionPlan(agentSessionId: string, plan: LinearAgentPlanStep[]): Promise<void> {
    await setLinearAgentSessionPlan(this.request.bind(this), agentSessionId, plan);
  }

  /** Whether an issue (id or identifier) is delegated to the connected app. */
  async isIssueDelegatedToViewer(issueId: string): Promise<boolean> {
    return isLinearIssueDelegatedToViewer(this.request.bind(this), issueId);
  }

  /** The user messages among a session's 50 newest activities, oldest first. */
  async getAgentSessionPrompts(agentSessionId: string): Promise<LinearAgentPrompt[]> {
    return listLinearAgentPrompts(this.request.bind(this), agentSessionId);
  }

  /**
   * Register a webhook for Issue events across all public teams.
   *
   * @param url - Webhook target URL (e.g. a relay ingest URL).
   * @param secret - Signing secret Linear uses for the `linear-signature` header.
   * @returns The created webhook id.
   * @throws When the API rejects the webhook (e.g. duplicate URL).
   */
  async createWebhook(url: string, secret: string): Promise<{ id: string }> {
    const data = await this.request<{
      webhookCreate: { success: boolean; webhook: { id: string } | null };
    }>(
      `mutation CreateWebhook($input: WebhookCreateInput!) {
        webhookCreate(input: $input) { success webhook { id } }
      }`,
      { input: { url, secret, allPublicTeams: true, resourceTypes: ["Issue"] } },
    );
    if (!data.webhookCreate.success || !data.webhookCreate.webhook) {
      throw new Error("Linear webhook creation did not succeed");
    }
    return { id: data.webhookCreate.webhook.id };
  }

  /**
   * Execute a GraphQL query or mutation against the Linear API.
   *
   * @param query - GraphQL document string.
   * @param variables - Optional GraphQL variables map.
   * @returns The `data` payload from a successful response.
   * @throws When HTTP fails or GraphQL returns errors. Queries retry transient
   *   failures; mutations are sent once, so a retry cannot duplicate a write.
   *   Network failures are kept out of error tracking either way.
   */
  private async request<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const response = await fetchWithRetry(
      this.baseUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: await this.authorizationHeader(),
        },
        body: JSON.stringify({ query, variables }),
      },
      {
        fetchImpl: this.fetchImpl,
        maxRetries: query.trimStart().startsWith("mutation") ? 0 : undefined,
      },
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Linear API error (${response.status}): ${errorText}`);
    }

    const json = (await response.json()) as {
      data?: T;
      errors?: Array<{ message: string }>;
    };

    if (json.errors && json.errors.length > 0) {
      throw new Error(`Linear GraphQL error: ${json.errors[0]?.message}`);
    }

    return json.data as T;
  }

  /**
   * Store an issue identifier → UUID mapping in the in-memory cache.
   *
   * @param identifier - Human-readable issue ID (e.g. `ENG-42`).
   * @param id - Linear internal UUID.
   */
  private cacheIssueId(identifier: string, id: string): void {
    this.issueIdCache.set(identifier, id);
  }

  /**
   * Fetch a Linear issue by UUID or human-readable identifier (e.g. `ENG-42`).
   *
   * Linear's `issue(id:)` accepts both forms. `IssueFilter` has no `identifier`
   * field, so lookups must not use `issues(filter: { identifier: ... })`.
   *
   * @returns The selected fields, or `undefined` if the issue does not exist.
   * @throws When the GraphQL request fails for a reason other than not found.
   */
  private async fetchIssueById<T>(id: string, fields: string): Promise<T | undefined> {
    try {
      const data = await this.request<{ issue: T | null }>(
        `
        query IssueById($id: String!) {
          issue(id: $id) {
            ${fields}
          }
        }
        `,
        { id },
      );
      return data?.issue ?? undefined;
    } catch (error) {
      if (isLinearNotFoundError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Resolve a Linear issue UUID from its identifier string.
   *
   * @param identifier - Human-readable issue ID (e.g. `ENG-42`) or UUID.
   * @returns Internal UUID, or `undefined` if not found.
   * @throws When the GraphQL request fails.
   */
  async getIssueIdByIdentifier(identifier: string): Promise<string | undefined> {
    const cached = this.issueIdCache.get(identifier);
    if (cached) {
      return cached;
    }

    const issue = await this.fetchIssueById<{ id: string; identifier: string }>(
      identifier,
      "id identifier",
    );
    if (!issue) {
      return undefined;
    }

    this.cacheIssueId(issue.identifier, issue.id);
    return issue.id;
  }

  /**
   * Create a top-level Linear issue in a team.
   *
   * @param title - Issue title.
   * @param description - Issue body (markdown).
   * @param teamId - Target team UUID.
   * @returns Created issue id, identifier, and URL.
   * @throws When creation fails or GraphQL returns unsuccessful result.
   */
  async createIssue(title: string, description: string, teamId: string): Promise<LinearIssue> {
    const data = await this.request<{
      issueCreate: {
        success: boolean;
        issue: { id: string; identifier: string; url: string };
      };
    }>(
      `
      mutation IssueCreate($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue {
            id
            identifier
            url
          }
        }
      }
      `,
      {
        input: {
          title,
          description,
          teamId,
        },
      },
    );

    if (!data.issueCreate.success) {
      throw new Error("Failed to create Linear issue");
    }

    const issue = data.issueCreate.issue;
    this.cacheIssueId(issue.identifier, issue.id);

    return {
      id: issue.id,
      identifier: issue.identifier,
      url: issue.url,
    };
  }

  /**
   * Create a sub-issue with a parent relationship.
   *
   * @param parentId - Parent issue UUID.
   * @param title - Sub-issue title.
   * @param description - Sub-issue body.
   * @param teamId - Target team UUID.
   * @returns Created sub-issue id, identifier, and URL.
   * @throws When creation fails or GraphQL returns unsuccessful result.
   */
  async createSubIssue(
    parentId: string,
    title: string,
    description: string,
    teamId: string,
  ): Promise<LinearIssue> {
    const data = await this.request<{
      issueCreate: {
        success: boolean;
        issue: { id: string; identifier: string; url: string };
      };
    }>(
      `
      mutation IssueCreate($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue {
            id
            identifier
            url
          }
        }
      }
      `,
      {
        input: {
          title,
          description,
          teamId,
          parentId,
        },
      },
    );

    if (!data.issueCreate.success) {
      throw new Error("Failed to create Linear sub-issue");
    }

    const issue = data.issueCreate.issue;
    this.cacheIssueId(issue.identifier, issue.id);

    return {
      id: issue.id,
      identifier: issue.identifier,
      url: issue.url,
    };
  }

  /**
   * Set an issue's parent (epic) relationship.
   *
   * @param issueId - Child issue UUID.
   * @param parentId - Parent issue UUID.
   * @throws When the update is unsuccessful or GraphQL fails.
   */
  async linkToParent(issueId: string, parentId: string): Promise<void> {
    const data = await this.request<{
      issueUpdate: { success: boolean };
    }>(
      `
      mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
        }
      }
      `,
      {
        id: issueId,
        input: {
          parentId,
        },
      },
    );

    if (!data.issueUpdate.success) {
      throw new Error("Failed to link issue to parent");
    }
  }

  /**
   * List all teams in the workspace (cached after first call).
   *
   * @returns Team id, key, and name records.
   * @throws When the GraphQL request fails.
   */
  async getTeams(): Promise<LinearTeam[]> {
    if (this.teamsCache) {
      return this.teamsCache;
    }

    const data = await this.request<{
      teams: { nodes: Array<{ id: string; key: string; name: string }> };
    }>(`
      query Teams {
        teams {
          nodes {
            id
            key
            name
          }
        }
      }
    `);

    const teams = data.teams.nodes;
    this.teamsCache = teams;
    return teams;
  }

  /**
   * Look up a team UUID by its short key.
   *
   * @param teamKey - Team key (e.g. `ENG`).
   * @returns Team UUID or `undefined` if not found.
   */
  async getTeamIdByKey(teamKey: string): Promise<string | undefined> {
    const teams = await this.getTeams();
    return teams.find((t) => t.key === teamKey)?.id;
  }

  /**
   * Fetch a full issue by its human-readable identifier (e.g. `ENG-42`).
   *
   * @param identifier - Human-readable issue ID or UUID.
   * @returns Full issue detail, or `undefined` if not found.
   * @throws When the GraphQL request fails.
   */
  async getIssueByIdentifier(identifier: string): Promise<LinearIssueDetail | undefined> {
    const node = await this.fetchIssueById<Record<string, unknown>>(
      identifier,
      ISSUE_DETAIL_FIELDS,
    );
    if (!node) return undefined;

    const issue = this.normalizeIssueDetail(node);
    this.cacheIssueId(issue.identifier, issue.id);
    return issue;
  }

  /**
   * Issues that block this one: its inverse relations of type `blocks` (a
   * `blocks` relation points from the blocker to the blocked issue).
   *
   * @param identifier - Human-readable issue ID or UUID.
   * @returns Blockers with their workflow state; `[]` when the issue is missing.
   * @throws When the GraphQL request fails.
   */
  async getIssueBlockers(identifier: string): Promise<LinearIssueBlocker[]> {
    const issue = await this.fetchIssueById<{
      inverseRelations?: {
        nodes?: Array<{
          type?: string;
          issue?: { identifier?: string; state?: { name?: string; type?: string } | null } | null;
        }>;
      };
    }>(
      identifier,
      "inverseRelations(first: 100) { nodes { type issue { identifier state { name type } } } }",
    );
    const blockers = new Map<string, LinearIssueBlocker>();
    for (const relation of issue?.inverseRelations?.nodes ?? []) {
      const blocker = relation.issue;
      if (relation.type !== "blocks" || !blocker?.identifier) continue;
      const state = blocker.state;
      blockers.set(blocker.identifier, {
        identifier: blocker.identifier,
        ...(state?.type ? { done: LINEAR_DONE_STATE_TYPES.has(state.type) } : {}),
        ...(state?.name ? { status: state.name } : {}),
      });
    }
    return [...blockers.values()];
  }

  /**
   * List comments on an issue (oldest first).
   *
   * @param issueId - Issue UUID.
   * @throws When the GraphQL request fails.
   */
  async getIssueComments(issueId: string): Promise<LinearComment[]> {
    const data = await this.request<{
      issue: {
        comments: { nodes: LinearComment[] };
      };
    }>(
      `
      query IssueComments($id: String!) {
        issue(id: $id) {
          comments(first: 100) {
            nodes {
              id
              body
              createdAt
              updatedAt
              user { name }
            }
          }
        }
      }
      `,
      { id: issueId },
    );

    return [...data.issue.comments.nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Post a markdown comment on an issue.
   *
   * @param issueId - Issue UUID.
   * @param body - Comment body (markdown).
   * @returns The created comment's id and time.
   * @throws When creation fails or GraphQL returns unsuccessful result.
   */
  async createComment(issueId: string, body: string): Promise<{ id: string; createdAt?: string }> {
    const data = await this.request<{
      commentCreate: { success: boolean; comment: { id: string; createdAt?: string } };
    }>(
      `
      mutation CommentCreate($input: CommentCreateInput!) {
        commentCreate(input: $input) {
          success
          comment { id createdAt }
        }
      }
      `,
      { input: { issueId, body } },
    );

    if (!data.commentCreate.success) {
      throw new Error("Failed to create Linear comment");
    }
    return data.commentCreate.comment;
  }

  /**
   * Upload a local file and attach it to a Linear issue.
   *
   * Uses `fileUpload` → PUT bytes → `attachmentCreate`. Accepts either an
   * issue UUID or a human identifier (e.g. `ENG-42`).
   *
   * @param issueKeyOrId - Issue UUID or identifier.
   * @param filePath - Absolute path to the local file.
   * @param options - Optional filename / MIME overrides.
   * @throws When upload or attachment creation fails.
   */
  async uploadAttachment(
    issueKeyOrId: string,
    filePath: string,
    options?: { filename?: string; mimeType?: string },
  ): Promise<void> {
    const filename = options?.filename || basename(filePath);
    const mimeType = options?.mimeType || mimeTypeFromFilename(filename);
    const bytes = readFileSync(filePath);

    let issueId = await this.getIssueIdByIdentifier(issueKeyOrId);
    if (!issueId) {
      if (/^[0-9a-f-]{36}$/i.test(issueKeyOrId)) {
        issueId = issueKeyOrId;
      } else {
        throw new Error(`Linear issue not found: ${issueKeyOrId}`);
      }
    }

    const uploadData = await this.request<{
      fileUpload: {
        success: boolean;
        uploadFile?: {
          uploadUrl: string;
          assetUrl: string;
          headers: Array<{ key: string; value: string }>;
        };
      };
    }>(
      `
      mutation FileUpload($contentType: String!, $filename: String!, $size: Int!) {
        fileUpload(contentType: $contentType, filename: $filename, size: $size) {
          success
          uploadFile {
            uploadUrl
            assetUrl
            headers {
              key
              value
            }
          }
        }
      }
      `,
      { contentType: mimeType, filename, size: bytes.byteLength },
    );

    if (!uploadData.fileUpload.success || !uploadData.fileUpload.uploadFile) {
      throw new Error("Linear fileUpload mutation failed");
    }

    const { uploadUrl, assetUrl, headers } = uploadData.fileUpload.uploadFile;
    const putHeaders: Record<string, string> = { "Content-Type": mimeType };
    for (const header of headers) {
      putHeaders[header.key] = header.value;
    }

    const putResponse = await fetch(uploadUrl, {
      method: "PUT",
      headers: putHeaders,
      body: bytes,
    });
    if (!putResponse.ok) {
      const errorText = await putResponse.text();
      throw new Error(`Linear file PUT failed (${putResponse.status}): ${errorText}`);
    }

    await createLinearAttachment(this.request.bind(this), {
      issueId,
      title: filename,
      url: assetUrl,
    });
  }

  /**
   * Attach a pull or merge request to an issue (once per URL).
   *
   * @param issueId - Issue UUID.
   * @throws When the attachment cannot be created.
   */
  async attachPullRequest(issueId: string, link: { url: string; title: string }): Promise<void> {
    await attachLinearPullRequest(this.request.bind(this), { issueId, ...link });
  }

  /**
   * Update an existing comment's markdown body.
   *
   * @param commentId - Comment UUID.
   * @param body - New comment body (markdown).
   * @throws When the update is unsuccessful or GraphQL fails.
   */
  async updateComment(commentId: string, body: string): Promise<void> {
    const data = await this.request<{
      commentUpdate: { success: boolean };
    }>(
      `
      mutation CommentUpdate($id: String!, $input: CommentUpdateInput!) {
        commentUpdate(id: $id, input: $input) {
          success
        }
      }
      `,
      { id: commentId, input: { body } },
    );

    if (!data.commentUpdate.success) {
      throw new Error("Failed to update Linear comment");
    }
  }

  /**
   * List workflow states for a team (cached per team).
   *
   * @param teamId - Team UUID.
   * @throws When the GraphQL request fails.
   */
  async getWorkflowStates(teamId: string): Promise<LinearWorkflowState[]> {
    const cached = this.workflowStatesCache.get(teamId);
    if (cached) return cached;

    const data = await this.request<{
      team: { states: { nodes: LinearWorkflowState[] } };
    }>(
      `
      query TeamStates($id: String!) {
        team(id: $id) {
          states {
            nodes {
              id
              name
              type
              position
            }
          }
        }
      }
      `,
      { id: teamId },
    );

    const states = data.team.states.nodes;
    this.workflowStatesCache.set(teamId, states);
    return states;
  }

  /**
   * List issue labels available to a team (includes workspace labels).
   *
   * Pages through the label connection until exhausted or {@link maxLabels}.
   * Soft-capped at 500 by default; `truncated` is true when more pages remain.
   *
   * @param teamId - Linear team UUID.
   * @param maxLabels - Soft upper bound on labels returned (default 500).
   * @returns Label id/name pairs plus whether the soft cap truncated.
   * @throws When the GraphQL request fails.
   */
  async getLabels(
    teamId: string,
    maxLabels: number = 500,
  ): Promise<{ labels: Array<{ id: string; name: string }>; truncated: boolean }> {
    type LabelNode = { id: string; name: string };
    type LabelsPage = {
      team: {
        labels: {
          nodes: LabelNode[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } | null;
    };

    const labels: LabelNode[] = [];
    const pageSize = 100;
    let after: string | null = null;
    let truncated = false;

    while (labels.length < maxLabels) {
      const first = Math.min(pageSize, maxLabels - labels.length);
      const data: LabelsPage = await this.request<LabelsPage>(
        `
        query TeamLabels($teamId: String!, $first: Int!, $after: String) {
          team(id: $teamId) {
            labels(first: $first, after: $after) {
              nodes { id name }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
        `,
        { teamId, first, after },
      );

      const connection = data.team?.labels;
      if (!connection) {
        break;
      }
      labels.push(...connection.nodes);
      if (!connection.pageInfo.hasNextPage || !connection.pageInfo.endCursor) {
        break;
      }
      after = connection.pageInfo.endCursor;
      if (labels.length >= maxLabels) {
        truncated = true;
        break;
      }
    }

    // Guard against APIs returning more nodes than `first` (or any overshoot):
    // slicing must still report truncated so callers exhaust before Unknown.
    return {
      labels: labels.slice(0, maxLabels),
      truncated: truncated || labels.length > maxLabels,
    };
  }

  /**
   * Replace an issue's labels with the given label ids.
   *
   * @param issueId - Issue UUID.
   * @param labelIds - Linear label UUIDs.
   * @throws When the update is unsuccessful or GraphQL fails.
   */
  async setIssueLabels(issueId: string, labelIds: string[]): Promise<void> {
    await this.updateIssue(issueId, { labelIds });
  }

  /**
   * Move an issue to a workflow state.
   *
   * @param issueId - Issue UUID.
   * @param stateId - Target workflow state UUID.
   * @throws When the update is unsuccessful or GraphQL fails.
   */
  async updateIssueState(issueId: string, stateId: string): Promise<void> {
    await this.updateIssue(issueId, { stateId });
  }

  /**
   * Set an issue's native estimate value.
   *
   * @param issueId - Issue UUID.
   * @param estimate - Estimate points value.
   * @throws When the update is unsuccessful or GraphQL fails.
   */
  async updateIssueEstimate(issueId: string, estimate: number): Promise<void> {
    await this.updateIssue(issueId, { estimate });
  }

  /**
   * Apply an IssueUpdateInput patch to an issue.
   *
   * @param issueId - Issue UUID.
   * @param input - Partial IssueUpdateInput fields.
   * @throws When the update is unsuccessful or GraphQL fails.
   */
  private async updateIssue(issueId: string, input: Record<string, unknown>): Promise<void> {
    const data = await this.request<{
      issueUpdate: { success: boolean };
    }>(
      `
      mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
        }
      }
      `,
      { id: issueId, input },
    );

    if (!data.issueUpdate.success) {
      throw new Error("Failed to update Linear issue");
    }
  }

  /**
   * Search issues using a Linear GraphQL IssueFilter expression.
   *
   * Query syntax: GraphQL IssueFilter object serialized as a JSON string, e.g.
   *   `{"state":{"name":{"eq":"Todo"}}}`
   * or a plain text string matched against the issue title
   * (case-insensitive contains).
   *
   * Full filter schema: https://studio.linear.app/graphql (search: IssueFilter)
   *
   * @param query - JSON IssueFilter or plain text title search.
   * @returns Matching issues (first 50) and total count of returned issues.
   * @throws When the filter JSON is invalid or the GraphQL request fails.
   */
  async searchIssues(query: string): Promise<{ issues: LinearIssueDetail[]; total: number }> {
    let filter: Record<string, unknown>;
    const trimmed = query.trim();

    if (trimmed.startsWith("{")) {
      try {
        filter = JSON.parse(trimmed);
      } catch (error) {
        throw new Error(
          `Invalid Linear IssueFilter JSON: ${error instanceof Error ? error.message : error}. ` +
            "See the IssueFilter schema at https://studio.linear.app/graphql",
        );
      }
    } else {
      filter = { title: { containsIgnoreCase: trimmed } };
    }

    const data = await this.request<{
      issues: { nodes: Array<Record<string, unknown>> };
    }>(
      `
      query SearchIssues($filter: IssueFilter!) {
        issues(filter: $filter, first: 50) {
          nodes {
            ${ISSUE_DETAIL_FIELDS}
          }
        }
      }
      `,
      { filter },
    );

    const issues = data.issues.nodes.map((node) => this.normalizeIssueDetail(node));
    for (const issue of issues) {
      this.cacheIssueId(issue.identifier, issue.id);
    }

    return { issues, total: issues.length };
  }

  /** Flatten GraphQL connection fields into a {@link LinearIssueDetail}. */
  private normalizeIssueDetail(node: Record<string, unknown>): LinearIssueDetail {
    const labels = node.labels as { nodes: LinearLabel[] } | undefined;
    const attachments = node.attachments as { nodes: LinearAttachment[] } | undefined;
    return {
      ...(node as unknown as Omit<LinearIssueDetail, "labels" | "attachments">),
      labels: labels?.nodes ?? [],
      attachments: attachments?.nodes ?? [],
    };
  }
}
