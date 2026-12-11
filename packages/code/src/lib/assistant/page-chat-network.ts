/**
 * Hosts a page chat's agent may connect to.
 *
 * A page chat reads untrusted content, and the dashboard API treats every
 * loopback request as the worker's owner. With open network access an injected
 * agent could `curl` the apply endpoint of the config proposal it just made, so
 * page chats get an allowlist: the model API, GitHub (for `gh`), and the
 * owner's `AGENT_SANDBOX_ALLOWED_DOMAINS`, never a name for this machine.
 */

import { isIP } from "net";

const ANTHROPIC_DOMAINS = [
  "api.anthropic.com",
  "platform.claude.com",
  "console.anthropic.com",
  "claude.ai",
];

const GITHUB_DOMAINS = ["github.com", "api.github.com", "*.githubusercontent.com"];

/** Variables that point Claude Code at another model endpoint. */
const MODEL_URL_VARS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_FOUNDRY_BASE_URL",
];

/** Cloud model providers: the switch that selects one, and its API hosts. */
const CLOUD_PROVIDER_DOMAINS: ReadonlyArray<[string, readonly string[]]> = [
  ["CLAUDE_CODE_USE_BEDROCK", ["*.amazonaws.com"]],
  ["CLAUDE_CODE_USE_VERTEX", ["*.googleapis.com"]],
  ["CLAUDE_CODE_USE_FOUNDRY", ["*.services.ai.azure.com", "login.microsoftonline.com"]],
];

/**
 * Whether an allowlist entry could lead back to this machine: a match-all, an
 * IP address, a single-label name (`localhost`, a LAN or MagicDNS host), or a
 * local or tailnet domain (Tailscale Serve publishes the dashboard there).
 */
function mayReachThisMachine(domain: string): boolean {
  const name = domain.toLowerCase().replace(/\.$/, "");
  if (isIP(name.replace(/^\[|\]$/g, "")) !== 0) return true;
  const labels = name.replace(/^(\*\.)+/, "").split(".");
  if (labels.length < 2 || labels.includes("*")) return true;
  // A numeric last label is a short or partial IP form (`127.1`).
  const last = labels.at(-1) ?? "";
  if (/^(0x[0-9a-f]*|\d+)$/.test(last)) return true;
  return last === "localhost" || last === "local" || name.endsWith(".ts.net");
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/**
 * The network allowlist of a page chat.
 *
 * @param env - The worker's environment.
 * @throws When the model endpoint is on this machine or an IP address, which
 *   cannot be allowed without opening the way to the dashboard.
 */
export function pageChatAllowedDomains(env: NodeJS.ProcessEnv = process.env): string[] {
  const domains = [...ANTHROPIC_DOMAINS, ...GITHUB_DOMAINS];
  for (const name of MODEL_URL_VARS) {
    const value = env[name]?.trim();
    const host = value ? hostOf(value) : null;
    if (!host) continue;
    if (mayReachThisMachine(host)) {
      throw new Error(
        `Chats about a run, PR or automation cannot use the model endpoint in ${name} (${host}): ` +
          "they are kept off this machine and its local network names so they cannot call the " +
          "dashboard. Use the workspace assistant, or point it at a public hostname.",
      );
    }
    domains.push(host);
  }
  for (const [flag, hosts] of CLOUD_PROVIDER_DOMAINS) {
    if (env[flag] && env[flag] !== "0") domains.push(...hosts);
  }
  const extra = [env.GH_HOST ?? "", ...(env.AGENT_SANDBOX_ALLOWED_DOMAINS ?? "").split(",")]
    .map((domain) => domain.trim())
    .filter((domain) => domain && !mayReachThisMachine(domain));
  return [...new Set([...domains, ...extra])];
}
