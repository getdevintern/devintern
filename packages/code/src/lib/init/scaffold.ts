/**
 * Templates for `devintern init`: per-tracker credential step tables and env
 * file rendering, shared by the interactive wizard and `init --yes`.
 */

import {
  BUNDLED_TRELLO_API_KEY,
  GITHUB_FINE_GRAINED_TOKEN_URL,
  githubTokenLinkDetails,
  stepLink,
} from "@devintern/task-trackers";
import type { EnvPromptStep } from "@devintern/task-trackers";
import { TRACKER_CAPABILITIES } from "../trackers/capabilities";
import { DEFAULT_MARKDOWN_TASKS_DIR } from "./markdown-tasks-dir";

export type { EnvPromptStep };

/** Per-tracker setup guides on the DevIntern website. */
export const TRACKER_DOCS: Record<string, string> = {
  jira: "https://devintern.com/docs/code/jira-integration",
  linear: "https://devintern.com/docs/code/linear-integration",
  github: "https://devintern.com/docs/code/github-issues-integration",
  gitlab: "https://devintern.com/docs/code/gitlab-integration",
  "azure-devops": "https://devintern.com/docs/code/azure-devops-integration",
  asana: "https://devintern.com/docs/code/asana-integration",
  trello: "https://devintern.com/docs/code/trello-integration",
  markdown: "https://devintern.com/docs/code/markdown-tasks",
};

/** Guide for the optional PR-integration GitHub token. */
export const GITHUB_PR_DOCS = "https://devintern.com/docs/code/github-integration";

/** Fine-grained token link; {@link githubTokenLinkDetails} adds permissions and the classic link. */
export const GITHUB_TOKEN_LINK = GITHUB_FINE_GRAINED_TOKEN_URL;

export const TRACKER_SETUP: Record<string, EnvPromptStep[]> = {
  jira: [
    {
      key: "JIRA_BASE_URL",
      label: "JIRA instance URL (without trailing slash)",
      example: "https://your-company.atlassian.net",
    },
    { key: "JIRA_EMAIL", label: "JIRA account email", example: "you@company.com" },
    {
      key: "JIRA_API_TOKEN",
      secret: true,
      label: "JIRA API token",
      link: "https://id.atlassian.com/manage-profile/security/api-tokens",
    },
    {
      key: "JIRA_DEFAULT_PROJECT_KEY",
      label: "Default JIRA project key",
      example: "PROJ",
      optional: true,
    },
  ],
  linear: [
    {
      key: "LINEAR_API_KEY",
      secret: true,
      label: "Linear personal API key (Settings > Security & access > Personal API keys)",
      link: "https://linear.app/settings/account/security",
    },
    {
      key: "LINEAR_DEFAULT_TEAM_KEY",
      label: "Default Linear team key",
      example: "ENG",
      optional: true,
    },
  ],
  github: [
    {
      key: "GITHUB_TOKEN",
      secret: true,
      label: "GitHub personal access token",
      link: GITHUB_TOKEN_LINK,
      linkDetails: (values) => githubTokenLinkDetails(values.GITHUB_REPO),
    },
    {
      key: "GITHUB_REPO",
      label: "Repository",
      example: "owner/repo",
      defaultInBrackets: true,
    },
    {
      key: "GITHUB_STATUS_LABELS",
      label: "Comma-separated status label names",
      example: "todo,in progress,in review",
      optional: true,
    },
  ],
  gitlab: [
    {
      key: "GITLAB_BASE_URL",
      label: "GitLab instance URL (press Enter for https://gitlab.com)",
      example: "https://gitlab.example.com",
      optional: true,
      defaultValue: "https://gitlab.com",
    },
    {
      key: "GITLAB_TOKEN",
      secret: true,
      label: "GitLab personal access token (scopes: api)",
      link: (values) => {
        const host = (values.GITLAB_BASE_URL || "https://gitlab.com").replace(/\/+$/, "");
        const origin = /^https?:\/\//i.test(host) ? host : `https://${host}`;
        return `${origin}/-/user_settings/personal_access_tokens?name=DevIntern&scopes=api`;
      },
    },
    { key: "GITLAB_PROJECT", label: "Target project path", example: "group/sub/repo" },
    {
      key: "GITLAB_STATUS_LABELS",
      label: "Comma-separated status label names",
      example: "todo,in progress,in review",
      optional: true,
    },
  ],
  "azure-devops": [
    { key: "AZURE_DEVOPS_ORG", label: "Azure DevOps organization name", example: "my-org" },
    {
      key: "AZURE_DEVOPS_PAT",
      secret: true,
      label: "Azure DevOps personal access token (Work Items: Read & Write)",
      link: (values) =>
        `https://dev.azure.com/${values.AZURE_DEVOPS_ORG || "your-org"}/_usersSettings/tokens`,
    },
    { key: "AZURE_DEVOPS_PROJECT", label: "Azure DevOps project name", example: "MyProject" },
  ],
  asana: [
    {
      key: "ASANA_API_TOKEN",
      secret: true,
      label: "Asana personal access token (My apps > Personal access tokens)",
      link: "https://app.asana.com/0/my-apps",
    },
    {
      key: "ASANA_DEFAULT_PROJECT_GID",
      label: "Default Asana project GID",
      example: "1200000000000000",
      optional: true,
    },
  ],
  trello: [
    {
      key: "TRELLO_API_KEY",
      label: "Trello API key (press Enter to use the bundled DevIntern key)",
      optional: true,
      defaultValue: BUNDLED_TRELLO_API_KEY,
    },
    {
      key: "TRELLO_API_TOKEN",
      secret: true,
      label: "Trello API token",
      link: (values) =>
        `https://trello.com/1/authorize?expiration=never&scope=read,write&response_type=token&name=DevIntern&key=${
          values.TRELLO_API_KEY || BUNDLED_TRELLO_API_KEY
        }`,
    },
    {
      key: "TRELLO_DEFAULT_BOARD_ID",
      label: "Default Trello board ID",
      optional: true,
    },
  ],
  markdown: [
    {
      key: "MARKDOWN_TASKS_DIR",
      label: "Directory containing markdown task files",
      example: DEFAULT_MARKDOWN_TASKS_DIR,
      defaultValue: DEFAULT_MARKDOWN_TASKS_DIR,
    },
  ],
};

/** Optional PR-integration step offered when the chosen tracker is not GitHub. */
export const GITHUB_PR_TOKEN_STEP: EnvPromptStep = {
  key: "GITHUB_TOKEN",
  label: "GitHub token for creating pull requests",
  secret: true,
  link: GITHUB_TOKEN_LINK,
  linkDetails: () => githubTokenLinkDetails(),
  optional: true,
};

/**
 * Harness selection, CLI path, and authentication documentation shared by the
 * generated `.env`, `.env.example`, and tracked package examples.
 */
export const ENV_HARNESS_DOCS = `# Agent Harness Configuration
# Which AI agent to use: claude-code | opencode | codex | cursor | grok | deepseek | reasonix
# (also: antigravity | kimi | muse | qwen | goose | kilo-code | cline | pi)
# deepseek selects DeepSeek's official harness (experimental; CLI 'dsh');
# reasonix selects the community Reasonix CLI (CLI 'reasonix')
# Legacy: gemini still resolves to antigravity with a deprecation warning
# Defaults to 'claude-code' if not specified
#
# Accepts a comma-separated, priority-ordered list for automatic failover in
# worker mode: when the first harness hits its usage limit, the worker
# switches to the next entry and fails back to the first once its window
# resets. Unknown or not-installed entries are warned about and skipped.
# AGENT_HARNESS=claude-code,codex
AGENT_HARNESS=claude-code

# Optional: Path to the agent CLI executable.
# Leave unset — by default devintern uses the harness's standard command
# (e.g. 'claude' for claude-code, 'grok' for grok, 'dsh' for deepseek,
# 'reasonix' for reasonix) and locates it on your PATH automatically.
# Only set this if the CLI is NOT on your PATH or uses a non-standard name,
# in which case provide the command name or a full path.
# AGENT_CLI_PATH=/custom/path/to/claude

# Backward compatibility: CLAUDE_CLI_PATH is still supported as a fallback
# CLAUDE_CLI_PATH=claude

# Official DeepSeek Harness (AGENT_HARNESS=deepseek) authenticates headless runs
# through the launch environment. Set DEEPSEEK_API_KEY here (or in $DSH_HOME/.env).
# DEEPSEEK_API_KEY=sk-your-deepseek-api-key`;

/** Shared documentation tail appended to both `.env` and `.env.example`. */
const ENV_COMMON_TAIL = `${ENV_HARNESS_DOCS}

# Note: Agents will be run with --dangerously-skip-permissions and --max-turns (agent-specific)
# This allows for elevated permissions and extended conversations for complex tasks

# Optional: extra tools for the read-only analysis runs (clarity check, estimation).
# Those runs use the harness's read-only mode when supported; web fetch/search stays
# allowed on Claude Code, but MCP tools are blocked unless listed here
# (comma-separated, harness tool naming; whole-server entries also allow its write tools).
# AGENT_ANALYSIS_ALLOWED_TOOLS=mcp__notion,mcp__figma__get_design_context

# Optional: Output Directory Configuration
# Base directory for saving task-related files (defaults to a private per-user directory, <tmpdir>/devintern-tasks-<uid>)
# DEVINTERN_OUTPUT_DIR=/tmp/devintern-tasks-1000

# Optional: Enable verbose logging by default
# VERBOSE=true

# Optional: GitHub authentication (PRs and worker reviews)
#
# Normal CLI and workspace mode: GITHUB_TOKEN
# Workspace @mentions use the central DevIntern AI App through the relay;
# its App ID and private key never belong in this file.
# Unattended runs also need LICENSE_KEY. See https://devintern.com/pricing/
#
#   GITHUB_TOKEN (personal access token)
#     Personal / interactive CLI use, and required for TASK_TRACKER=github
#     (Issues). App credentials cannot substitute.
#     Used for --create-pr and all local GitHub API work in relay-backed workspaces.
#     Create at: https://github.com/settings/tokens
#     Classic: 'repo' scope (or 'public_repo' for public repos only)
#     Fine-grained: 'Pull requests: Read and write' + 'Contents: Read and write'
#     Automatic CI fixes also need Actions (Read) and Commit statuses (Read).
#     Auto-merge also needs Checks (Read) and Commit statuses (Read).
#     (add 'Issues: Read and write' when TASK_TRACKER=github)
# GITHUB_TOKEN=your-github-token-here
#
#   Customer-owned GitHub App (advanced, no-relay installations only)
#     Use this for air-gapped polling or devintern webhook serve when events
#     cannot pass through the hosted relay. It provides @mention identity,
#     installation API tokens, and slug[bot] commit attribution.
#     Both GITHUB_APP_ID and a private key are required; ID alone is ignored.
#     Create at: https://github.com/settings/apps (or your org's settings)
#     Install the App on your repositories after generating a private key.
#     Permissions: Contents (Read and write), Pull requests (Read and write).
#     Automatic CI fixes also need Actions and Commit statuses (Read).
#     Auto-merge also needs Checks and Commit statuses (Read).
#     Mentions/webhooks also need review-comment + issue-comment permissions:
#     https://devintern.com/docs/code/github-integration
# GITHUB_APP_ID=123456
# GITHUB_APP_PRIVATE_KEY_PATH=/path/to/your-app.private-key.pem
# Or base64 (CI/CD): base64 -i your-key.pem (macOS) / base64 -w 0 (Linux)
# GITHUB_APP_PRIVATE_KEY_BASE64=LS0tLS1CRUdJTi4uLg==
#
# Precedence when both are set:
#   CLI / PR creation: GITHUB_TOKEN is used.
#   Relay-backed workspace: GITHUB_TOKEN is used; custom App credentials are ignored.
#   No-relay workspace / webhook serve: the custom App is preferred (bot identity).

# Experimental GitLab code-host integration (--create-pr opens a merge request).
# Independent from TASK_TRACKER; supports GitLab.com or one default Self-Managed instance.
# DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST=true
# GITLAB_CODE_HOST_URL=https://gitlab.example.com
# GITLAB_CODE_HOST_TOKEN=glpat_xxxxxxxxxxxx
# Optional SSH aliases, custom CA bundle, and explicit proxy:
# GITLAB_CODE_HOST_ALIASES=corp-git,gitlab.internal
# GITLAB_CODE_HOST_CA_FILE=/path/to/company-ca.pem
# GITLAB_CODE_HOST_PROXY=http://proxy.example.com:8080
# Optional stricter automatic-review actor allowlist (comma-separated usernames).
# GITLAB_REVIEWER_ALLOWLIST=alice,bob

# Bitbucket app password for creating pull requests
# Create at: https://bitbucket.org/account/settings/app-passwords/
# Required permissions: 'Repositories: Write'
# BITBUCKET_TOKEN=your-bitbucket-app-password-here

# Note: Bitbucket workspace is automatically detected from your git remote URL

# Optional: License Key
# You can purchase a license at https://devintern.com/pricing
# Required for unattended automation (systemd, cron, CI, webhook server) on private repositories;
# public repositories are free after sign-in, and interactive use needs no license
# License keys start with CODE-****
# LICENSE_KEY=CODE-XXXX-XXXX-XXXX-XXXX
`;

/**
 * Full multi-tracker `.env.example` template generated from `TRACKER_SETUP`.
 * Everything is commented out except an example `TASK_TRACKER` line.
 */
export function buildEnvExample(): string {
  const sections: string[] = [
    "# @devintern/code Environment Configuration",
    "# Copy this file to .env and update with your actual values",
    "",
    "# Which task tracker to use: " + Object.keys(TRACKER_SETUP).join(" | "),
    "# Run 'devintern init' in an interactive terminal for a guided setup.",
    "TASK_TRACKER=jira",
    "",
  ];

  for (const [trackerId, steps] of Object.entries(TRACKER_SETUP)) {
    const displayName = TRACKER_CAPABILITIES[trackerId]?.displayName ?? trackerId;
    sections.push(`# --- ${displayName} (TASK_TRACKER=${trackerId}) ---`);
    const docs = TRACKER_DOCS[trackerId];
    if (docs) {
      sections.push(`# Setup guide: ${docs}`);
    }
    const placeholders: Record<string, string> = {};
    for (const step of steps) {
      const link = stepLink(step, placeholders);
      sections.push(`# ${step.label}${step.optional ? " (optional)" : ""}`);
      if (link) {
        sections.push(`# Create one at: ${link}`);
      }
      const value = step.example ?? step.defaultValue ?? "";
      sections.push(`# ${step.key}=${value}`);
      if (step.example) placeholders[step.key] = step.example;
    }
    sections.push("");
  }

  return sections.join("\n") + "\n" + ENV_COMMON_TAIL;
}

/**
 * Render a real `.env` for the chosen tracker with values collected by the
 * wizard. Skipped optional vars are written commented-out so users can find
 * them later.
 */
export function renderEnvFile(trackerId: string, values: Record<string, string>): string {
  const displayName = TRACKER_CAPABILITIES[trackerId]?.displayName ?? trackerId;
  const steps = TRACKER_SETUP[trackerId] ?? [];
  const lines: string[] = [
    "# @devintern/code Environment Configuration",
    "# Generated by 'devintern init'",
    "",
    `TASK_TRACKER=${trackerId}`,
    "",
    `# ${displayName} configuration`,
  ];
  const docs = TRACKER_DOCS[trackerId];
  if (docs) {
    lines.push(`# Setup guide: ${docs}`);
  }

  const written = new Set<string>();
  for (const step of steps) {
    const value = values[step.key];
    if (value) {
      lines.push(`${step.key}=${value}`);
    } else {
      lines.push(`# ${step.key}=${step.example ?? ""}`);
    }
    written.add(step.key);
  }

  // Extra values outside the tracker's own steps (e.g. GITHUB_TOKEN for PR
  // creation when the tracker is not GitHub).
  const extras = Object.entries(values).filter(([key, value]) => value && !written.has(key));
  if (extras.length > 0) {
    lines.push("", "# Pull Request integration");
    for (const [key, value] of extras) {
      lines.push(`${key}=${value}`);
    }
  }

  return lines.join("\n") + "\n\n" + ENV_COMMON_TAIL;
}

export { stepLink };
