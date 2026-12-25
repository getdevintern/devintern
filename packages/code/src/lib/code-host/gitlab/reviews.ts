/** GitLab merge-request feedback normalization and mutation primitives. */

import { readFileSync } from "fs";
import type {
  ProcessedConversationComment,
  ProcessedReviewComment,
  ProcessedReviewFeedback,
} from "../../../types/github-webhooks";
import { normalizeCodeHostUrl } from "../index";
import { isWorkerComment } from "../../review/mention-trigger";
import { Utils } from "../../utils";
import {
  bodyParser,
  branchSchema,
  commitStatusSchema,
  discussionSchema,
  errorDetailOf,
  ignoreBody,
  jobSchema,
  listOf,
  memberSchema,
  mergeRequestSchema,
  pipelineSchema,
  projectAccessSchema,
  userSchema,
} from "./response-schemas";
import type { BodyParser, GitLabMergeRequest, GitLabNote, GitLabUser } from "./response-schemas";
import type { z } from "zod";

export interface GitLabReviewClientOptions {
  caFile?: string;
  proxy?: string;
  fetch?: GitLabFetch;
}

type GitLabFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GitLabReviewContext {
  projectId: number;
  projectPath: string;
  mergeRequest: GitLabMergeRequest;
  feedback: ProcessedReviewFeedback;
  /** Discussions to reply to after a successful push. */
  discussionIds: string[];
  discussionByNoteId: Record<number, string>;
  /** All note ids included in the prompt, for durable local deduplication. */
  noteIds: number[];
}

export interface GitLabPollingFeedback {
  discussionId: string;
  noteId: number;
  author: GitLabUser;
  createdAt: string;
}

/** Parse an ISO timestamp from a GitLab payload; anything else is `undefined`. */
function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export interface GitLabPollingSnapshot {
  state: string;
  headSha: string;
  webUrl: string;
  assignedReviewerIds: number[];
  feedback: GitLabPollingFeedback[];
  sourceBranch: string;
  targetBranch: string;
  /** When GitLab merged the MR (epoch ms), for a merged MR. */
  mergedAt?: number;
  baseSha?: string;
  mergeability: GitLabMergeability;
}

export type GitLabMergeability =
  | "mergeable"
  | "conflicts"
  | "behind"
  | "checking"
  | "blocked"
  | "unknown";

export interface GitLabChangeRequestInfo {
  number: number;
  title: string;
  state: string;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  mergeability: GitLabMergeability;
  webUrl: string;
}

export interface GitLabCiFailure {
  externalId: string;
  name: string;
  conclusion: string;
  detailsUrl?: string;
  jobId?: number;
}

export interface GitLabCiSnapshot {
  state: "unknown" | "pending" | "success" | "failure";
  failures: GitLabCiFailure[];
  jobIds: number[];
}

const ACTIVE_CI_STATUSES = new Set([
  "created",
  "waiting_for_resource",
  "preparing",
  "pending",
  "running",
  "scheduled",
]);

/** Resolve the aggregate CI state from parsed pipelines, jobs, and commit statuses. */
function ciSnapshotState(
  pipelines: ReadonlyArray<{ status: string }>,
  jobs: ReadonlyArray<{ status: string }>,
  statuses: ReadonlyArray<{ status: string }>,
  hasFailures: boolean,
): GitLabCiSnapshot["state"] {
  if (hasFailures) return "failure";
  const entries = [...pipelines, ...jobs, ...statuses];
  if (entries.some((entry) => ACTIVE_CI_STATUSES.has(entry.status))) return "pending";
  // An unreadable entry parses to an empty status. It could hide a failure,
  // so never report success while one is present.
  if (entries.some((entry) => entry.status === "")) return "unknown";
  const hasSuccess =
    pipelines.some((pipeline) => pipeline.status === "success") ||
    (pipelines.length === 0 && statuses.some((status) => status.status === "success"));
  return hasSuccess ? "success" : "unknown";
}

/** The earlier notes of a discussion as thread context for `note`, if there are any. */
function threadBefore(
  note: GitLabNote,
  context: readonly GitLabNote[],
): Pick<ProcessedReviewComment, "thread"> {
  const thread = context
    .slice(0, context.indexOf(note))
    .map(({ id, author, body }) => ({ id, author: author.username, body }));
  return thread.length > 0 ? { thread } : {};
}

/** REST API v4 client for manual GitLab merge-request review addressing. */
export class GitLabReviewsClient {
  readonly instanceUrl: string;
  private apiUrl: string;
  private token: string;
  private ca?: string;
  private proxy?: string;
  private fetchImpl: GitLabFetch;

  constructor(token: string, instanceUrl: string, options: GitLabReviewClientOptions = {}) {
    this.instanceUrl = normalizeCodeHostUrl(instanceUrl);
    this.apiUrl = `${this.instanceUrl}/api/v4`;
    this.token = token;
    this.proxy = options.proxy;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (options.caFile) this.ca = readFileSync(options.caFile, "utf8");
  }

  /** Fetch, authorize, and normalize actionable MR discussions. */
  async getReviewContext(projectPath: string, iid: number): Promise<GitLabReviewContext> {
    const [currentUser, project] = await Promise.all([
      this.requestJson("/user", userSchema),
      this.requestJson(`/projects/${encodeURIComponent(projectPath)}`, projectAccessSchema),
    ]);
    const mergeRequest = await this.requestJson(
      `/projects/${project.id}/merge_requests/${iid}`,
      mergeRequestSchema,
    );

    if (mergeRequest.state !== "opened") {
      throw new Error(`MR is ${mergeRequest.state}, not open. Cannot address review.`);
    }
    if (
      mergeRequest.source_project_id !== project.id ||
      mergeRequest.target_project_id !== project.id
    ) {
      throw new Error(
        "Fork merge requests are not supported; manual review addressing requires same-project branches.",
      );
    }

    const accessLevel = Math.max(
      project.permissions?.project_access?.access_level ?? 0,
      project.permissions?.group_access?.access_level ?? 0,
    );
    if (accessLevel < 30) {
      throw new Error(
        "The configured GitLab identity does not have Developer-or-higher project access.",
      );
    }
    const sourceBranch = await this.requestJson(
      `/projects/${project.id}/repository/branches/${encodeURIComponent(mergeRequest.source_branch)}`,
      branchSchema,
    );
    if (sourceBranch.can_push !== true) {
      throw new Error(
        `The configured GitLab identity cannot push to source branch '${mergeRequest.source_branch}'.`,
      );
    }

    const discussions = await this.getAllPages(
      discussionSchema,
      `/projects/${project.id}/merge_requests/${iid}/discussions`,
    );
    const reviewComments: ProcessedReviewComment[] = [];
    const conversationComments: ProcessedConversationComment[] = [];
    const discussionIds = new Set<string>();
    const discussionByNoteId: Record<number, string> = {};
    const noteIds: number[] = [];
    const reviewers: string[] = [];

    // Only Developer-or-higher members may steer a run; one lookup per author.
    // A non-member (404) is excluded; any other lookup failure propagates so the
    // run fails and is retried rather than silently dropping the author's notes.
    const accessByAuthor = new Map<number, Promise<boolean>>();
    const isMember = (author: GitLabUser): Promise<boolean> => {
      let allowed = accessByAuthor.get(author.id);
      if (!allowed) {
        allowed = this.getMemberAccessLevelOrThrow(project.id, author.id).then((level) => {
          if (level === null || level < 30) {
            console.log(
              `⛔ Ignoring notes by @${author.username} on ${project.path_with_namespace}!${iid}: ` +
                "not a Developer-or-higher member",
            );
            return false;
          }
          return true;
        });
        accessByAuthor.set(author.id, allowed);
      }
      return allowed;
    };

    for (const discussion of discussions) {
      const candidateNotes = discussion.notes.filter(
        (note) => this.isHumanFeedback(note, currentUser.id) && note.body.trim().length > 0,
      );
      const humanNotes: GitLabNote[] = [];
      for (const note of candidateNotes) {
        if (await isMember(note.author)) humanNotes.push(note);
      }
      if (humanNotes.length === 0) continue;

      const resolvableNotes = discussion.notes.filter((note) => note.resolvable);
      if (resolvableNotes.length > 0 && resolvableNotes.every((note) => note.resolved === true)) {
        continue;
      }

      // What came before in the discussion, the worker's own answers included.
      const context = discussion.notes.filter(
        (note) => !note.system && (humanNotes.includes(note) || note.author.id === currentUser.id),
      );

      for (const note of humanNotes) {
        const thread = threadBefore(note, context);
        noteIds.push(note.id);
        discussionIds.add(discussion.id);
        discussionByNoteId[note.id] = discussion.id;
        if (!reviewers.includes(note.author.username)) reviewers.push(note.author.username);

        if (note.position) {
          reviewComments.push({
            id: note.id,
            path: note.position.new_path ?? note.position.old_path ?? "unknown",
            line: note.position.new_line ?? note.position.old_line ?? null,
            side: note.position.new_line == null ? "LEFT" : "RIGHT",
            diffHunk: "",
            body: note.body,
            reviewer: note.author.username,
            isReply: note !== discussion.notes[0],
            ...thread,
          });
        } else {
          conversationComments.push({
            id: note.id,
            body: note.body,
            author: note.author.username,
            createdAt: note.created_at,
            ...thread,
          });
        }
      }
    }

    return {
      projectId: project.id,
      projectPath: project.path_with_namespace,
      mergeRequest,
      feedback: {
        prNumber: iid,
        prTitle: mergeRequest.title,
        repository: project.path_with_namespace,
        branch: mergeRequest.source_branch,
        reviewer: reviewers.join(", ") || "GitLab reviewer",
        reviewState: reviewComments.length > 0 ? "changes_requested" : "commented",
        reviewBody: null,
        comments: reviewComments,
        ...(conversationComments.length > 0 ? { conversationComments } : {}),
      },
      discussionIds: [...discussionIds],
      discussionByNoteId,
      noteIds,
    };
  }

  /** Fetch lifecycle and unresolved discussion signals for registered-MR polling. */
  async getPollingSnapshot(project: string | number, iid: number): Promise<GitLabPollingSnapshot> {
    const encodedProject = encodeURIComponent(String(project));
    const [currentUser, mergeRequest, discussions] = await Promise.all([
      this.requestJson("/user", userSchema),
      this.requestJson(`/projects/${encodedProject}/merge_requests/${iid}`, mergeRequestSchema),
      this.getAllPages(
        discussionSchema,
        `/projects/${encodedProject}/merge_requests/${iid}/discussions`,
      ),
    ]);
    const feedback: GitLabPollingFeedback[] = [];
    for (const discussion of discussions) {
      const unresolved = discussion.notes.some((note) => note.resolvable && note.resolved !== true);
      if (!unresolved) continue;
      for (const note of discussion.notes) {
        if (
          note.resolvable &&
          note.resolved !== true &&
          this.isHumanFeedback(note, currentUser.id) &&
          note.body.trim()
        ) {
          feedback.push({
            discussionId: discussion.id,
            noteId: note.id,
            author: note.author,
            createdAt: note.created_at,
          });
        }
      }
    }
    return {
      state: mergeRequest.state,
      headSha: mergeRequest.sha,
      webUrl: mergeRequest.web_url,
      assignedReviewerIds: (mergeRequest.reviewers ?? []).map((reviewer) => reviewer.id),
      feedback,
      sourceBranch: mergeRequest.source_branch,
      targetBranch: mergeRequest.target_branch,
      mergedAt: parseTimestamp(mergeRequest.merged_at),
      baseSha: mergeRequest.diff_refs?.base_sha,
      mergeability: this.mergeability(mergeRequest.detailed_merge_status),
    };
  }

  /** Resolve an MR into the provider-neutral shape used by local base synchronization. */
  async getChangeRequest(projectPath: string, iid: number): Promise<GitLabChangeRequestInfo> {
    const project = await this.requestJson(
      `/projects/${encodeURIComponent(projectPath)}`,
      projectAccessSchema,
    );
    const mergeRequest = await this.requestJson(
      `/projects/${project.id}/merge_requests/${iid}`,
      mergeRequestSchema,
    );
    if (
      mergeRequest.source_project_id !== project.id ||
      mergeRequest.target_project_id !== project.id
    ) {
      throw new Error(
        "Fork merge requests are not supported; conflict repair requires same-project branches.",
      );
    }
    const accessLevel = Math.max(
      project.permissions?.project_access?.access_level ?? 0,
      project.permissions?.group_access?.access_level ?? 0,
    );
    if (accessLevel < 30) {
      throw new Error(
        "The configured GitLab identity does not have Developer-or-higher project access.",
      );
    }
    const branch = await this.requestJson(
      `/projects/${project.id}/repository/branches/${encodeURIComponent(mergeRequest.source_branch)}`,
      branchSchema,
    );
    if (branch.can_push !== true) {
      throw new Error(
        `The configured GitLab identity cannot push to source branch '${mergeRequest.source_branch}'.`,
      );
    }
    return {
      number: iid,
      title: mergeRequest.title,
      state: mergeRequest.state,
      head: { ref: mergeRequest.source_branch, sha: mergeRequest.sha },
      base: {
        ref: mergeRequest.target_branch,
        sha: mergeRequest.diff_refs?.base_sha ?? "",
      },
      mergeability: this.mergeability(mergeRequest.detailed_merge_status),
      webUrl: mergeRequest.web_url,
    };
  }

  /** Post a top-level MR note. */
  async postMergeRequestNote(project: string | number, iid: number, body: string): Promise<void> {
    await this.requestJson(
      `/projects/${encodeURIComponent(String(project))}/merge_requests/${iid}/notes`,
      null,
      { method: "POST", body: JSON.stringify({ body }) },
    );
  }

  /** Normalize pipelines, required jobs, and external commit statuses for one MR head. */
  async getCiSnapshot(projectPath: string, headSha: string): Promise<GitLabCiSnapshot> {
    const project = await this.requestJson(
      `/projects/${encodeURIComponent(projectPath)}`,
      projectAccessSchema,
    );
    const pipelines = await this.getAllPages(
      pipelineSchema,
      `/projects/${project.id}/pipelines?sha=${encodeURIComponent(headSha)}`,
    );
    const jobs: z.infer<typeof jobSchema>[] = [];
    for (const pipeline of pipelines) {
      // An unreadable pipeline keeps its empty-status slot for ciSnapshotState,
      // but has no usable id to request jobs for.
      if (pipeline.id <= 0) continue;
      jobs.push(
        ...(await this.getAllPages(
          jobSchema,
          `/projects/${project.id}/pipelines/${pipeline.id}/jobs?include_retried=false`,
        )),
      );
    }
    const statuses = await this.getAllPages(
      commitStatusSchema,
      `/projects/${project.id}/repository/commits/${encodeURIComponent(headSha)}/statuses?all=true`,
    );

    const failures: GitLabCiFailure[] = [];
    const failedJobIds = new Set<number>();
    for (const job of jobs) {
      if (job.status !== "failed" || job.allow_failure === true) continue;
      failedJobIds.add(job.id);
      failures.push({
        externalId: `job:${project.id}:${headSha}:${job.id}`,
        name: job.name,
        conclusion: job.status,
        detailsUrl: job.web_url,
        jobId: job.id,
      });
    }
    for (const status of statuses) {
      if (
        status.status !== "failed" ||
        status.allow_failure === true ||
        failedJobIds.has(status.id)
      ) {
        continue;
      }
      failures.push({
        externalId: `status:${project.id}:${headSha}:${status.id}`,
        name: status.name ?? `commit-status-${status.id}`,
        conclusion: status.status,
        detailsUrl: status.target_url ?? undefined,
      });
    }

    // A pipeline without a usable id had no jobs read, so its own status cannot
    // vouch for it: count it as unreadable.
    const statePipelines = pipelines.map((pipeline) =>
      pipeline.id > 0 ? pipeline : { ...pipeline, status: "" },
    );
    return {
      state: ciSnapshotState(statePipelines, jobs, statuses, failures.length > 0),
      failures,
      jobIds: [...failedJobIds],
    };
  }

  /** Fetch raw traces for required failed jobs. Missing traces are ignored, not treated as green. */
  async getJobTraces(projectPath: string, jobIds: number[]): Promise<string | null> {
    if (jobIds.length === 0) return null;
    const project = await this.requestJson(
      `/projects/${encodeURIComponent(projectPath)}`,
      projectAccessSchema,
    );
    const chunks: string[] = [];
    for (const jobId of jobIds.slice(0, 5)) {
      try {
        const response = await this.request(`/projects/${project.id}/jobs/${jobId}/trace`);
        const trace = await response.text();
        if (trace.trim()) chunks.push(`## Job ${jobId}\n${trace}`);
      } catch {
        // Traces can be erased or separately inaccessible. The failure
        // remains actionable; the agent receives metadata without a trace.
      }
    }
    return chunks.length > 0 ? chunks.join("\n\n") : null;
  }

  /** Effective project membership for an actor; missing/inaccessible means unknown. */
  async getMemberAccessLevel(project: string | number, userId: number): Promise<number | null> {
    try {
      const member = await this.requestJson(
        `/projects/${encodeURIComponent(String(project))}/members/all/${userId}`,
        memberSchema,
      );
      return member.access_level;
    } catch {
      return null;
    }
  }

  /**
   * Like {@link getMemberAccessLevel}, but an API failure propagates so a
   * trigger can fail closed and be evaluated again. `null` only means the user
   * is not a member (404).
   */
  async getMemberAccessLevelOrThrow(
    project: string | number,
    userId: number,
  ): Promise<number | null> {
    try {
      const member = await this.requestJson(
        `/projects/${encodeURIComponent(String(project))}/members/all/${userId}`,
        memberSchema,
      );
      return member.access_level;
    } catch (error) {
      if (/GitLab API error \(404\)/.test(error instanceof Error ? error.message : "")) {
        return null;
      }
      throw error;
    }
  }

  /** Abort if the MR branch advanced while the agent was working. */
  async assertHeadSha(projectId: number, iid: number, expectedSha: string): Promise<void> {
    const current = await this.requestJson(
      `/projects/${projectId}/merge_requests/${iid}`,
      mergeRequestSchema,
    );
    if (current.sha !== expectedSha) {
      throw new Error(
        `MR head changed while review feedback was being addressed (${expectedSha} -> ${current.sha}); refusing to push.`,
      );
    }
  }

  /** Reply to discussions without resolving them or changing reviewer assignments. */
  async replyToDiscussions(
    projectId: number,
    iid: number,
    discussionIds: string[],
    body: string,
  ): Promise<{ replied: number; failures: string[] }> {
    let replied = 0;
    const failures: string[] = [];
    for (const discussionId of discussionIds) {
      try {
        await this.requestJson(
          `/projects/${projectId}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}/notes`,
          null,
          { method: "POST", body: JSON.stringify({ body }) },
        );
        replied++;
      } catch (error) {
        failures.push(`${discussionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { replied, failures };
  }

  private isHumanFeedback(note: GitLabNote, currentUserId: number): boolean {
    const userType = note.author.user_type?.toLowerCase();
    return (
      !note.system &&
      !isWorkerComment(note.body) &&
      note.author.id !== currentUserId &&
      note.author.state !== "blocked" &&
      note.author.bot !== true &&
      userType !== "project_bot" &&
      userType !== "bot" &&
      userType !== "service_account"
    );
  }

  private mergeability(status: string | undefined): GitLabMergeability {
    if (status === "mergeable") return "mergeable";
    if (status === "conflict") return "conflicts";
    if (status === "need_rebase") return "behind";
    if (status === "unchecked" || status === "checking" || status === "preparing") {
      return "checking";
    }
    if (
      status === "discussions_not_resolved" ||
      status === "draft_status" ||
      status === "ci_must_pass" ||
      status === "ci_still_running" ||
      status === "not_approved" ||
      status === "requested_changes" ||
      status === "merge_request_blocked"
    ) {
      return "blocked";
    }
    return "unknown";
  }

  private async getAllPages<T>(element: z.ZodType<T>, path: string): Promise<T[]> {
    const items: T[] = [];
    let page = 1;
    for (let pagesRead = 0; pagesRead < 100; pagesRead++) {
      const separator = path.includes("?") ? "&" : "?";
      const response = await this.request(`${path}${separator}per_page=100&page=${page}`);
      items.push(...bodyParser(listOf(element), path)(await response.json()));
      const next = response.headers.get("x-next-page");
      if (!next) break;
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed <= page) break;
      page = parsed;
    }
    return items;
  }

  /** `schema` parses the response body; `null` for calls that do not read it. */
  private requestJson<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T>;
  private requestJson(path: string, schema: null, init?: RequestInit): Promise<void>;
  private async requestJson<T>(
    path: string,
    schema: z.ZodType<T> | null,
    init: RequestInit = {},
  ): Promise<T | void> {
    const response = await this.request(path, init);
    const parse: BodyParser<T | void> = schema ? bodyParser(schema, path) : ignoreBody;
    return parse(await response.json());
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const requestInit = {
      ...init,
      headers: {
        "PRIVATE-TOKEN": this.token,
        Accept: "application/json",
        "Content-Type": "application/json",
        ...init.headers,
      },
      ...(this.ca ? { tls: { ca: this.ca } } : {}),
      ...(this.proxy ? { proxy: this.proxy } : {}),
    } as RequestInit;
    const response =
      this.fetchImpl === globalThis.fetch
        ? await Utils.fetchWithRetry(`${this.apiUrl}${path}`, requestInit)
        : await this.fetchImpl(`${this.apiUrl}${path}`, requestInit);
    if (!response.ok) {
      let detail = `${response.status} ${response.statusText}`.trim();
      try {
        const body: unknown = await response.json();
        detail = errorDetailOf(body) ?? detail;
      } catch {
        // Preserve the status fallback for non-JSON errors.
      }
      throw new Error(`GitLab API error (${response.status}): ${detail}`);
    }
    return response;
  }
}
