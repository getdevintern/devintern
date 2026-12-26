export type TrackerType =
  | "jira"
  | "markdown"
  | "linear"
  | "trello"
  | "azure-devops"
  | "asana"
  | "github"
  | "gitlab";

export interface TrackerConfig {
  backend: {
    type: TrackerType;
    directory?: string;
  };
  verbose?: boolean;
  /**
   * Notices about deprecated settings this config still relies on. They are also
   * printed to stderr on load; a UI that clears the screen must show them itself.
   */
  deprecations?: string[];
  jira?: {
    domain: string;
    email: string;
    apiToken: string;
    defaultProjectKey: string;
    verbose?: boolean;
  };
  linear?: {
    apiKey: string;
    defaultTeamKey?: string;
  };
  trello?: {
    apiKey: string;
    apiToken: string;
    defaultBoardId?: string;
    defaultListName?: string;
  };
  azureDevOps?: {
    organization: string;
    pat: string;
    defaultProject: string;
  };
  asana?: {
    apiToken: string;
    defaultProjectGid?: string;
  };
  github?: {
    token: string;
    owner: string;
    repo: string;
    repository: string;
  };
  gitlab?: {
    token: string;
    projectPath: string;
    baseUrl: string;
  };
}
