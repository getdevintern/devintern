/**
 * Environment of a page chat's harness process.
 *
 * The dashboard runs in the worker process, which merges the workspace `.env`
 * into `process.env` at startup (`applyWorkspaceProcessEnv`): tracker, Slack
 * and email credentials, license keys and so on. Sandboxes filter files, not
 * environment variables, so a page chat (open to `act` callers) is spawned
 * with an allowlisted environment instead of the inherited one: the system
 * basics, proxy and CA settings, agent CLI credentials and configuration, and
 * the GitHub token `gh` uses. The sandbox provider's own overlay is added
 * later by `spawnAgent`.
 */

import { agentCommitIdentityEnv } from "../utils/git-identity";

/** Variables passed through by exact name. */
const PASS_NAMES = new Set([
  // System basics.
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  // Network: proxies and custom CAs.
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  // `gh pr view/diff/checks` (documented in dashboard-assistant.md).
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  // Muse (Meta) CLI credential.
  "META_API_KEY",
]);

/**
 * Variables passed through by prefix: locale and XDG directories, and the
 * agent CLIs' own credentials and configuration (the agent needs them to
 * run; they are not workspace integration secrets).
 */
const PASS_PREFIXES = [
  "LC_",
  "XDG_",
  "ANTHROPIC_",
  "CLAUDE_",
  "OPENAI_",
  "CODEX_",
  "GEMINI_",
  "CURSOR_",
  "OPENCODE_",
  "DEEPSEEK_",
  "DSH_",
  "MOONSHOT_",
  "KIMI_",
  "DASHSCOPE_",
  "QWEN_",
  "XAI_",
  "GROK_",
  "OPENROUTER_",
  "GOOSE_",
  "MUSE_",
  "ANTIGRAVITY_",
  "CLINE_",
  "KILO_",
];

/** Whether `name` reaches a page chat's agent. */
function isPageChatEnvName(name: string): boolean {
  return PASS_NAMES.has(name) || PASS_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * The spawn environment of a page chat: the allowlisted part of `source`,
 * the run's commit identity when git has none, then the harness overlay.
 *
 * @param overlay - Overlay from `buildHeadlessAgentInvocation`, if any.
 * @param source - Environment to filter (defaults to `process.env`).
 */
export function pageChatSpawnEnv(
  overlay: Record<string, string> | undefined,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && isPageChatEnvName(name)) env[name] = value;
  }
  return { ...env, ...agentCommitIdentityEnv(), ...overlay };
}
