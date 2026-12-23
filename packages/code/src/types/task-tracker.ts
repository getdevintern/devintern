/**
 * Platform-agnostic task tracker domain types for `@devintern/code`.
 *
 * These types are normalized representations that do not couple to any
 * particular tracker (JIRA, Linear, Trello, etc.).
 */

import { TaskTrackerError } from "./task-tracker-errors";

export { AuthenticationError, TaskTrackerError, TransitionError } from "./task-tracker-errors";

export interface TaskTrackerConfig {
  type: string;
  // Tracker-specific configuration is added by concrete implementations
}

/** Normalized task/issue representation. */
export interface Task {
  key: string;
  summary: string;
  description?: unknown;
  renderedDescription?: string;
  issueType: string;
  status: string;
  priority?: string;
  assignee?: string;
  reporter: string;
  created: string;
  updated: string;
  labels: string[];
  components: string[];
  fixVersions: string[];
  /** Platform-specific raw payload — used by concrete implementations. */
  raw: unknown;
}

/** Generic comment shape, free of tracker-specific formats like ADF. */
export interface Comment {
  id: string;
  author: string;
  body: unknown;
  renderedBody?: string;
  created: string;
  updated: string;
}

export interface LinkedResource {
  type: string;
  field?: string;
  url?: string;
  description: string;
  linkType?: string;
  issueKey?: string;
  summary?: string;
}

export interface DetailedRelatedIssue {
  key: string;
  summary: string;
  description?: unknown;
  renderedDescription?: string;
  issueType: string;
  status: string;
  priority?: string;
  assignee?: string;
  reporter: string;
  created: string;
  updated: string;
  labels: string[];
  components: string[];
  fixVersions: string[];
  linkType: string;
  relationshipDirection: string;
}

export interface FormattedTaskDetails {
  key: string;
  summary: string;
  description?: unknown;
  renderedDescription?: string;
  issueType: string;
  status: string;
  priority?: string;
  assignee?: string;
  reporter: string;
  created: string;
  updated: string;
  labels: string[];
  components: string[];
  fixVersions: string[];
  linkedResources: LinkedResource[];
  relatedIssues: DetailedRelatedIssue[];
  comments: Comment[];
  /** Comments withheld because their authors lack write access (public GitHub). */
  omittedCommentCount?: number;
  attachments: Array<{
    id?: string;
    filename: string;
    /** Metadata is absent for trackers that only report a name and URL (Linear). */
    size?: number;
    mimeType?: string;
    created?: string;
    author?: string;
    content: string;
  }>;
  /**
   * Worker-generated "Stacked on" section for a tracker ticket whose run is
   * stacked on an unmerged blocker's branch (see `lib/dependencies/stacked-base.ts`).
   * Trusted text: the worker wrote it, not the ticket author.
   */
  stackedOnSection?: string;
}

export interface TaskTrackerCommentContent {
  format: "markdown" | "plain" | "html";
  body: string;
}

// ------------------------------------------------------------------
// Error hierarchy
// ------------------------------------------------------------------

export class TaskNotFoundError extends TaskTrackerError {
  constructor(taskKey: string) {
    super(`Task not found: ${taskKey}`);
    this.name = "TaskNotFoundError";
  }
}
