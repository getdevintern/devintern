/**
 * Per-tracker CLI capability flags.
 *
 * Central place declaring which optional CLI features (`--query`,
 * `--estimate`) each tracker supports, so adding a tracker or enabling a
 * capability is a one-line change instead of edits to scattered guards in
 * `src/index.ts`.
 */

export interface TrackerCapabilities {
  /** Human-readable tracker name for error/help text. */
  displayName: string;
  /** Environment variables required to use the tracker. */
  requiredEnv: string[];
  /** Supports `--query` batch selection via `searchTasks()`. */
  query: boolean;
  /** Example query shown in error/help text when relevant. */
  queryExample?: string;
  /**
   * Ready-tasks query `worker init` uses when the tracker has no
   * {@link defaultQuery}: the wizard's Enter, and non-interactive setup
   * without `--task-query`.
   */
  enterQuery?: string;
  /**
   * Label-based ready-tasks query `worker init` uses when none is given: open tickets
   * carrying the {@link DEVINTERN_LABEL} label (or the tracker's equivalent).
   * Undefined when the query language has no label filter (Asana) or when the
   * tracker selects without a label (Markdown, see {@link enterQuery}).
   */
  defaultQuery?: string;
  /** How a user puts the label on a ticket, for "0 tasks match" hints. */
  labelHowTo?: string;
  /** `worker init` can create the missing label through the tracker API. */
  labelCreation?: boolean;
  /** Supports `--estimate` (native estimation field or estimation comments). */
  estimate: boolean;
  /** Supports worker Mode 1 polling (a change detector is implemented). */
  poll: boolean;
  /**
   * Reports "blocked by" (`TaskTrackerClient.getBlockers`), natively or from a
   * `Depends on:` description line (Trello, markdown), so the worker's
   * dependency gate holds polled tickets back until their blockers are done.
   */
  dependencies: boolean;
}

export const TRACKER_CAPABILITIES: Record<string, TrackerCapabilities> = {
  jira: {
    displayName: "JIRA",
    requiredEnv: ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"],
    query: true,
    queryExample: `project = PROJ AND status = 'To Do'`,
    defaultQuery: `labels = devintern AND statusCategory != Done ORDER BY created ASC`,
    labelHowTo:
      "add the label devintern to a Jira issue (Labels field); Jira creates the label on first use",
    estimate: true,
    poll: true,
    dependencies: true,
  },
  linear: {
    displayName: "Linear",
    requiredEnv: ["LINEAR_API_KEY"],
    query: true,
    queryExample: `{"state":{"name":{"eq":"Todo"}}}`,
    defaultQuery: `{"labels":{"name":{"eqIgnoreCase":"devintern"}},"state":{"type":{"nin":["completed","canceled"]}}}`,
    labelHowTo:
      "add a label named devintern to an open Linear issue (create it in the team's label settings if it does not exist)",
    estimate: true,
    poll: true,
    dependencies: true,
  },
  github: {
    displayName: "GitHub",
    requiredEnv: ["GITHUB_TOKEN", "GITHUB_REPO"],
    query: true,
    queryExample: "is:open label:bug",
    defaultQuery: "is:open label:devintern",
    labelHowTo: "add the devintern label to an open issue in the repository",
    labelCreation: true,
    estimate: true,
    poll: true,
    dependencies: true,
  },
  gitlab: {
    displayName: "GitLab",
    requiredEnv: ["GITLAB_TOKEN", "GITLAB_PROJECT"],
    query: true,
    queryExample: "is:open label:bug",
    defaultQuery: "is:open label:devintern",
    labelHowTo: "add the devintern label to an open issue in the project",
    labelCreation: true,
    estimate: true,
    poll: true,
    dependencies: true,
  },
  "azure-devops": {
    displayName: "Azure DevOps",
    requiredEnv: ["AZURE_DEVOPS_ORG", "AZURE_DEVOPS_PAT", "AZURE_DEVOPS_PROJECT"],
    query: true,
    queryExample: "SELECT [System.Id] FROM WorkItems WHERE [System.State] = 'New'",
    defaultQuery:
      "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Tags] CONTAINS 'devintern' AND [System.State] NOT IN ('Closed', 'Done', 'Removed')",
    labelHowTo:
      "add the tag devintern to an open work item; Azure DevOps creates the tag on first use",
    estimate: true,
    poll: true,
    dependencies: true,
  },
  asana: {
    displayName: "Asana",
    requiredEnv: ["ASANA_API_TOKEN"],
    query: true,
    queryExample: `project:1200000000000000 section:"To Do" completed:false`,
    estimate: true,
    poll: true,
    dependencies: true,
  },
  trello: {
    displayName: "Trello",
    requiredEnv: ["TRELLO_API_KEY", "TRELLO_API_TOKEN"],
    query: true,
    queryExample: `list:"To Do" is:open`,
    defaultQuery: "label:devintern is:open",
    labelHowTo: "add a label named devintern to an open card on the board",
    estimate: false,
    poll: true,
    dependencies: true,
  },
  markdown: {
    displayName: "markdown",
    requiredEnv: ["MARKDOWN_TASKS_DIR"],
    query: true,
    queryExample: "status=todo",
    enterQuery: "status=todo",
    estimate: false,
    poll: true,
    dependencies: true,
  },
};

/** Label (tag in Azure DevOps) the default ready-tasks query selects. */
export const DEVINTERN_LABEL = "devintern";

/** The tracker's default ready-tasks query, or undefined when it has none. */
export function defaultTaskQuery(trackerType: string): string | undefined {
  return TRACKER_CAPABILITIES[trackerType]?.defaultQuery;
}

/**
 * Query for a new workspace when none is given: the wizard's Enter default, so
 * open tickets labeled devintern, or the wizard's Enter query where the tracker
 * has no label default (markdown). Undefined for a tracker without either.
 */
export function newWorkspaceQuery(trackerType: string | undefined): string | undefined {
  if (!trackerType) return undefined;
  return defaultTaskQuery(trackerType) ?? TRACKER_CAPABILITIES[trackerType]?.enterQuery;
}

/** Whether `query` is the tracker's default ready-tasks query. */
export function isDefaultTaskQuery(trackerType: string, query: string | undefined): boolean {
  const fallback = defaultTaskQuery(trackerType);
  return Boolean(fallback && query?.trim() === fallback);
}

/** Whether `worker init` can create the {@link DEVINTERN_LABEL} label for this tracker. */
export function supportsLabelCreation(trackerType: string): boolean {
  return TRACKER_CAPABILITIES[trackerType]?.labelCreation ?? false;
}

/**
 * What to say when the default query matches no tasks: how to label a
 * ticket. Undefined for any other query (its author knows what it selects).
 */
export function defaultQueryZeroMatchHint(
  trackerType: string,
  query: string | undefined,
): string | undefined {
  if (!isDefaultTaskQuery(trackerType, query)) return undefined;
  const howTo = TRACKER_CAPABILITIES[trackerType]?.labelHowTo;
  return howTo
    ? `No open ticket is labeled ${DEVINTERN_LABEL} yet: ${howTo}, and the worker picks it up on the next poll`
    : undefined;
}

/** All supported `TASK_TRACKER` values. */
export function supportedTrackers(): string[] {
  return Object.keys(TRACKER_CAPABILITIES);
}

/** Trackers that support `--query`, for help/error text. */
export function trackersSupportingQuery(): string[] {
  return Object.keys(TRACKER_CAPABILITIES).filter((t) => TRACKER_CAPABILITIES[t].query);
}

/** Trackers that support `--estimate`, for help/error text. */
export function trackersSupportingEstimate(): string[] {
  return Object.keys(TRACKER_CAPABILITIES).filter((t) => TRACKER_CAPABILITIES[t].estimate);
}

/** Whether `trackerType` supports `--query`. Unknown trackers report false. */
export function supportsQuery(trackerType: string): boolean {
  return TRACKER_CAPABILITIES[trackerType]?.query ?? false;
}

/** Whether `trackerType` supports `--estimate`. Unknown trackers report false. */
export function supportsEstimate(trackerType: string): boolean {
  return TRACKER_CAPABILITIES[trackerType]?.estimate ?? false;
}

/** Whether `trackerType` supports worker polling. Unknown trackers report false. */
export function supportsPolling(trackerType: string): boolean {
  return TRACKER_CAPABILITIES[trackerType]?.poll ?? false;
}

/** Trackers that support worker polling, for help/error text. */
export function trackersSupportingPolling(): string[] {
  return Object.keys(TRACKER_CAPABILITIES).filter((t) => TRACKER_CAPABILITIES[t].poll);
}

/** Whether `trackerType` reports blockers. Unknown trackers report false. */
export function supportsDependencies(trackerType: string): boolean {
  return TRACKER_CAPABILITIES[trackerType]?.dependencies ?? false;
}

/** Trackers whose blockers gate polled tickets, for help/error text. */
export function trackersSupportingDependencies(): string[] {
  return Object.keys(TRACKER_CAPABILITIES).filter((t) => TRACKER_CAPABILITIES[t].dependencies);
}
