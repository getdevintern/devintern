/**
 * Inline `env` keys the configuration assistant sees as written.
 *
 * Every other key is treated as a secret. Add a key only when its value is an
 * identifier or a setting that cannot hold a credential: never a token, key,
 * password, secret, webhook URL, or a proxy or endpoint URL (those can carry
 * credentials in forms that are not recognized).
 */
const PLAIN_ENV_KEYS: ReadonlySet<string> = new Set([
  // Trackers and code hosts
  "TASK_TRACKER",
  "JIRA_BASE_URL",
  "JIRA_DEFAULT_PROJECT_KEY",
  "LINEAR_DEFAULT_TEAM_KEY",
  "GITHUB_REPO",
  "GITHUB_STATUS_LABELS",
  "GITHUB_BOT_ALIASES",
  "GITHUB_APP_ID",
  "GH_HOST",
  "GITLAB_BASE_URL",
  "GITLAB_PROJECT",
  "GITLAB_STATUS_LABELS",
  "GITLAB_REVIEWER_ALLOWLIST",
  "GITLAB_CODE_HOST_URL",
  "GITLAB_CODE_HOST_ALIASES",
  "DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST",
  "AZURE_DEVOPS_ORG",
  "AZURE_DEVOPS_PROJECT",
  "ASANA_DEFAULT_PROJECT_GID",
  "ASANA_STORY_POINTS_FIELD",
  "TRELLO_DEFAULT_BOARD_ID",
  "MARKDOWN_TASKS_DIR",
  // Agent and run settings
  "AGENT_HARNESS",
  "AGENT_MODEL",
  "AGENT_EFFORT",
  "AGENT_SANDBOX",
  "AGENT_SANDBOX_ALLOWED_DOMAINS",
  "AGENT_HARNESS_TIMEOUT_MINUTES",
  "CLAUDE_CODE_MODEL",
  "CLAUDE_MAX_TURNS",
  "CODEX_MODEL",
  "GROK_MODEL",
  "MUSE_MODEL",
  "OPENCODE_MODEL",
  "AUTO_REVIEW_ITERATIONS",
  "CI_FIX_MAX_ATTEMPTS",
  "HOOK_RETRIES",
  "PR_LABELS",
  "PR_ATTRIBUTION",
  "DEVINTERN_GIT_AUTHOR_NAME",
  "DEVINTERN_PUSH_UNFINISHED_WORK",
  "DEVINTERN_ARTIFACT_PROVIDER",
  "DEVINTERN_ARTIFACT_REGION",
  "DEVINTERN_ARTIFACT_BUCKET",
]);

/**
 * Whether an inline env value may be shown. A listed key still counts as a
 * secret when its value looks like it carries credentials that URL redaction
 * does not cover (`user:password@host` without a scheme, an unencoded `@` in a
 * password).
 */
export function isPlainEnvValue(key: string, value: string): boolean {
  if (!PLAIN_ENV_KEYS.has(key)) return false;
  const rest = value.replace(/:\/\/[^/@\s"']+@/g, "://");
  return !(rest.includes("@") && rest.includes(":"));
}
