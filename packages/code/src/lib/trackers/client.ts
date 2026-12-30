/**
 * Task tracker client contract for `@devintern/code`.
 *
 * Defines the normalized interface that core workflow code depends on.
 * Concrete implementations (e.g. {@link JiraTaskTrackerClient}) translate
 * platform-specific APIs into this common contract.
 *
 * Pattern follows {@link TaskBackend} in `@devintern/pm`.
 */

import type { AttachmentBudget } from "@devintern/task-trackers";
import type {
  Comment,
  DetailedRelatedIssue,
  FormattedTaskDetails,
  LinkedResource,
  Task,
  TaskTrackerCommentContent,
} from "../../types/task-tracker";

/** A ticket that blocks another one, as the tracker natively models it. */
export interface TaskBlocker {
  /** Tracker task key of the blocking ticket (same shape as `Task.key`). */
  key: string;
  /**
   * Whether the tracker reports the blocker finished (Jira status category
   * `done`, Linear `completed`/`canceled`, a closed GitHub or GitLab issue, an
   * Azure DevOps `Completed`/`Removed` state, a completed Asana task, an
   * archived or Done-list Trello card, a done markdown task). `undefined`
   * when the tracker did not say (for example the blocker was not found).
   */
  done?: boolean;
  /** Tracker status name, for wait reasons (`In Progress`). */
  status?: string;
}

/** An issue on a code host that turns `#12` into a link to it. */
export interface TrackerIssueReference {
  provider: "github" | "gitlab";
  /** Browser root of the host, e.g. `https://github.com`. */
  instanceUrl: string;
  /** `owner/repo`, or the full GitLab namespace path. */
  projectPath: string;
  number: number;
}

export interface RunHoldOptions {
  /** Labels whose application endorses the task's current text. */
  triggerLabels: string[];
  /** Whether the hold may be announced on the task. */
  notify: boolean;
  /** Also hold an outsider's task that no trigger label ever endorsed. */
  requireEndorsement?: boolean;
}

export interface TaskTrackerClient {
  // ------------------------------------------------------------------
  // Core task operations
  // ------------------------------------------------------------------

  /** Fetch a single task by its tracker-specific key. */
  getTask(taskKey: string): Promise<Task>;

  /** Search tasks using a tracker-native query string. */
  searchTasks(query: string): Promise<{ tasks: Task[]; total: number }>;

  /**
   * Why the task must not run yet, or `null` when it may. Only trackers where
   * outsiders can change a task's text implement it (public GitHub
   * repositories).
   */
  checkRunHold?(task: Task, options: RunHoldOptions): Promise<string | null>;

  /** List comments for a task, excluding automation noise where possible. */
  getComments(taskKey: string): Promise<Comment[]>;

  /** Transition a task to a named workflow status. */
  transitionStatus(taskKey: string, statusName: string): Promise<void>;

  /**
   * Move a task that is not started or finished yet to the workflow's first
   * "started" status, whatever it is named.
   *
   * @returns The status name moved to, or `null` when the task stayed put
   */
  transitionToStarted?(taskKey: string): Promise<string | null>;

  /**
   * Show a pull request on the task itself. Calling it again for the same URL
   * must not add a second link.
   */
  linkPullRequest?(taskKey: string, link: { url: string; title: string }): Promise<void>;

  /**
   * The issue behind a task this client fetched, for references in a pull
   * request body. Only trackers hosted next to the code implement it, so a
   * numeric key of another tracker is never read as an issue number.
   */
  issueReference?(task: Task): TrackerIssueReference | undefined;

  /** Status labels replaced by a GitHub/GitLab issue transition, when applicable. */
  actionedStatusLabels?(): string[];

  /** Extract plain text from a task's description field. */
  extractDescriptionText(task: Task): string;

  /**
   * Extract a markdown-formatted view of a task's description for content
   * parsing such as execution preferences.
   *
   * {@link extractDescriptionText} is the persisted identity for actioned and
   * retry state, so it must stay stable across upgrades. Trackers whose plain
   * text loses headings or code fences can expose a richer view here without
   * changing those digests. Defaults to {@link extractDescriptionText}.
   */
  extractDescriptionMarkdown?(task: Task): string;

  // ------------------------------------------------------------------
  // Related work
  // ------------------------------------------------------------------

  /** Extract linked resources (URLs, issue links, etc.) from a task. */
  extractLinkedResources(task: Task): LinkedResource[];

  /** Fetch and format detailed related work items for a task. */
  getRelatedWorkItems(task: Task): Promise<DetailedRelatedIssue[]>;

  /**
   * Tickets that block this one ("is blocked by"), natively or from a
   * `Depends on:` description line (Trello, markdown), with their done state.
   * Only trackers whose capability declares `dependencies` implement it. A
   * tracker plan or account without the feature (GitLab Free, Asana without
   * dependencies, GitHub without issue dependencies) returns `[]` instead of
   * throwing; other failures throw.
   */
  getBlockers?(taskKey: string): Promise<TaskBlocker[]>;

  /** Assemble a normalized {@link FormattedTaskDetails} from raw task data. */
  formatTaskDetails(
    task: Task,
    comments: Comment[],
    linkedResources: LinkedResource[],
    relatedIssues: DetailedRelatedIssue[],
  ): FormattedTaskDetails;

  // ------------------------------------------------------------------
  // Attachments
  // ------------------------------------------------------------------

  /**
   * List the files attached to a task, for trackers whose task payload does not
   * include them. Kept out of {@link getTask}, which the worker calls often.
   */
  listAttachments?(taskKey: string): Promise<FormattedTaskDetails["attachments"]>;

  /**
   * Download all direct attachments on a task to a local directory.
   *
   * @param budget - Limits shared by all attachment downloads of a run.
   * @returns Map from each attachment's `content` to its local path.
   */
  downloadAttachments(
    taskKey: string,
    outputDir: string,
    budget?: AttachmentBudget,
  ): Promise<Map<string, string>>;

  /** Download attachments referenced by URLs embedded in HTML content. */
  downloadAttachmentsFromContent(
    htmlContent: string,
    outputDir: string,
    existingMap?: Map<string, string>,
    budget?: AttachmentBudget,
  ): Promise<Map<string, string>>;

  // ------------------------------------------------------------------
  // Comments
  // ------------------------------------------------------------------

  /** Post a generic comment to a task. */
  postComment(taskKey: string, content: TaskTrackerCommentContent): Promise<void>;

  /** Post a rich implementation-success comment. */
  postImplementationComment(
    taskKey: string,
    agentOutput: string,
    taskSummary?: string,
  ): Promise<void>;

  /** Post a clarity / feasibility assessment comment. */
  postClarityComment(taskKey: string, assessment: unknown): Promise<void>;

  /** Post an incomplete-implementation comment. */
  postIncompleteImplementationComment(
    taskKey: string,
    agentOutput: string,
    taskSummary?: string,
  ): Promise<void>;

  /**
   * Check whether an automation failure marker comment (incomplete
   * implementation or processing failure) exists on the task. The retry gate
   * treats its absence as "the ticket's failure comment was removed", which
   * unlocks a retry. Bookkeeping lives in lib/retry-state.ts.
   */
  hasIncompleteImplementationMarker(taskKey: string): Promise<boolean>;

  /** Post a comment when an assessment fails (max turns or parse error). */
  postAssessmentFailure(
    taskKey: string,
    failureType: "max-turns" | "parse-error",
    rawOutput: string,
  ): Promise<void>;

  // ------------------------------------------------------------------
  // Estimation (optional — trackers without estimation fields can no-op or throw)
  // ------------------------------------------------------------------

  /**
   * Find a previously-posted automated estimation comment.
   *
   * `updated` is the comment's last-modified timestamp (falling back to its
   * creation timestamp when the tracker exposes no edit time). The
   * re-estimation gate prefers the durable baseline in lib/state/estimation-state.ts
   * and uses this value only as a fallback for tasks estimated before that
   * state existed, because the estimation's own field and comment writes must
   * not schedule another estimation.
   */
  findEstimationComment(
    taskKey: string,
  ): Promise<{ commentId: string; created: string; updated: string } | null>;

  /**
   * Discover the editable estimation field for a task.
   * @returns Field identifier, or `null` when none found.
   */
  discoverEstimationField(taskKey?: string): Promise<string | null>;

  /**
   * Update an estimation value on a task.
   * @throws When the field is not editable or the update fails.
   */
  updateEstimation(taskKey: string, fieldId: string, value: number): Promise<void>;

  /** Post a new automated estimation comment. */
  postEstimationComment(taskKey: string, result: unknown): Promise<void>;

  /** Update an existing automated estimation comment in place. */
  updateEstimationComment(taskKey: string, commentId: string, result: unknown): Promise<void>;
}
