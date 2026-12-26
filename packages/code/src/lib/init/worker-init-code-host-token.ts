/**
 * The worker wizard's pull-request token step for checkouts that are not on
 * GitHub: ask GitLab checkouts for a GitLab token, and tell Bitbucket and
 * other hosts what applies to them instead of asking for a GitHub token.
 */

import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname } from "path";

import { parseEnvContent, promptSteps } from "@devintern/task-trackers";
import { upsertEnvVars } from "@devintern/utils";

import {
  normalizeCodeHostUrl,
  parseGitLabHostAliases,
  parseGitRemoteUrl,
} from "../code-host/provider";
import { isGitLabCodeHostEnabled, resolveGitLabCodeHostConfig } from "../code-host/shared";
import { Utils } from "../utils";
import { writeSecretFile } from "../utils/secret-file";
import { gitHubSlugFromRemote, loadWorkspaceConfig } from "../workspace/config";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { TRACKER_SETUP } from "./scaffold";
import type { LogFn } from "./worker-init-policy";
import type { PromptRun } from "./worker-init-run";

const GITLAB_DOCS = "https://devintern.com/docs/code/gitlab-integration";
const BITBUCKET_DOCS = "https://devintern.com/docs/code/configuration#bitbucket";

type Env = Record<string, string | undefined>;
type GitLabTokenKey = "GITLAB_TOKEN" | "GITLAB_CODE_HOST_TOKEN";

/** Where a remote's pull requests would be opened. */
type RemoteHost =
  | { provider: "github" }
  | { provider: "bitbucket" }
  | { provider: "gitlab"; instanceUrl: string }
  | { provider: "other"; hostname: string };

/** Hostname of a network remote; null for local paths and `file://` URLs. */
function remoteHostname(remote: string): string | null {
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(remote)) {
    try {
      const url = new URL(remote);
      return url.protocol === "file:" ? null : url.hostname.toLowerCase() || null;
    } catch {
      return null;
    }
  }
  // SCP style (`git@host:path`). Two characters at least, so `C:\repo` is a path.
  const scp = remote.match(/^(?:[^@/:]+@)?([^/\\:]{2,}):/);
  return scp?.[1]?.toLowerCase() ?? null;
}

/** Classify a remote with the code-host layer's host rules. */
function remoteHost(remote: string, env: Env): RemoteHost | null {
  if (gitHubSlugFromRemote(remote)) return { provider: "github" };
  const parsed = parseGitRemoteUrl(remote, {
    gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
  });
  if (parsed?.provider === "gitlab") {
    return { provider: "gitlab", instanceUrl: parsed.instanceUrl };
  }
  if (parsed) return { provider: parsed.provider === "github" ? "github" : "bitbucket" };
  const hostname = remoteHostname(remote);
  if (!hostname) return null;
  // e.g. `ssh.github.com:443`
  if (hostname === "github.com" || hostname.endsWith(".github.com")) return { provider: "github" };
  return { provider: "other", hostname };
}

/**
 * The host of the checkout's `origin`. Without one that names a host, the
 * workspace's `[[repos]]` remotes decide, GitHub first. Null when neither does.
 */
async function pullRequestHost(run: PromptRun, env: Env): Promise<RemoteHost | null> {
  const result = await Utils.executeGitCommand(["remote", "get-url", "origin"], { cwd: run.cwd });
  const origin = result.success ? remoteHost(result.output.trim(), env) : null;
  if (origin) return origin;
  try {
    const config = loadWorkspaceConfig(workspaceConfigPath(run.workspaceDir));
    const hosts = config.repos.flatMap((repo) => remoteHost(repo.remote, env) ?? []);
    return hosts.find((host) => host.provider === "github") ?? hosts[0] ?? null;
  } catch {
    // An unreadable workspace is reported by the workspace step.
    return null;
  }
}

function readEnvFile(envPath: string): Record<string, string> {
  return existsSync(envPath) ? parseEnvContent(readFileSync(envPath, "utf8")) : {};
}

/**
 * Save a token to the workspace `.env` with owner-only permissions.
 *
 * Every earlier assignment is removed first (including a commented template
 * placeholder): `upsertEnvVars` replaces only the first match, and
 * `parseEnvFile` reads the last, so leaving a duplicate would make a later
 * `--env-file` rotation rewrite one line while the old token still won.
 */
export function saveEnvToken(
  envPath: string,
  key: "GITHUB_TOKEN" | GitLabTokenKey,
  token: string,
  log: LogFn,
): void {
  const existingText = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const assignment = new RegExp(`^\\s*#?\\s*(?:export\\s+)?${key}=`);
  const withoutToken = existingText
    .split("\n")
    .filter((line) => !assignment.test(line))
    .join("\n");
  mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 });
  writeSecretFile(envPath, upsertEnvVars(withoutToken, { [key]: token }));
  process.env[key] = token;
  log(`💾 Saved ${key} to ${envPath}`);
}

/**
 * The key merge requests on `instanceUrl` read the token from. The code-host
 * layer and git credentials reuse the tracker's `GITLAB_TOKEN` only for the
 * GitLab tracker on that same instance.
 */
function gitLabTokenKey(run: PromptRun, env: Env, instanceUrl: string): GitLabTokenKey {
  if (run.trackerType !== "gitlab") return "GITLAB_CODE_HOST_TOKEN";
  try {
    const trackerUrl = normalizeCodeHostUrl(env.GITLAB_BASE_URL || "https://gitlab.com");
    return trackerUrl === instanceUrl ? "GITLAB_TOKEN" : "GITLAB_CODE_HOST_TOKEN";
  } catch {
    return "GITLAB_CODE_HOST_TOKEN";
  }
}

/** Ask for the optional GitLab token, linking to the instance's token page. */
async function promptGitLabToken(
  run: PromptRun,
  key: GitLabTokenKey,
  instanceUrl: string,
): Promise<string | undefined> {
  const trackerStep = TRACKER_SETUP.gitlab!.find((step) => step.key === "GITLAB_TOKEN")!;
  const link =
    typeof trackerStep.link === "function"
      ? trackerStep.link({ GITLAB_BASE_URL: instanceUrl })
      : trackerStep.link;
  run.log(
    "\n📦 DevIntern opens merge requests on GitLab (experimental). A token with the `api` scope enables that (skip to set it up later).",
  );
  run.log(`🔗 Create your GitLab token at:\n   ${link}`);
  run.log(`   Setup: ${GITLAB_DOCS}`);
  const values: Record<string, string> = {};
  await promptSteps(
    [
      {
        key,
        label: "GitLab token for creating merge requests",
        secret: true,
        optional: true,
      },
    ],
    run.prompt,
    run.log,
    values,
    run.promptSecret,
  );
  return values[key];
}

/**
 * A saved token alone does not open merge requests: name what the code-host
 * layer would still refuse at run time.
 */
function noteMissingGitLabSettings(run: PromptRun, envPath: string, instanceUrl: string): void {
  const env: Env = { ...process.env, ...readEnvFile(envPath), TASK_TRACKER: run.trackerType };
  const missing: string[] = [];
  if (!isGitLabCodeHostEnabled(env.DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST)) {
    missing.push("DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST=true");
  }
  const profile = resolveGitLabCodeHostConfig(instanceUrl, {
    ...env,
    DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
  });
  if (!profile.ok) missing.push("GITLAB_CODE_HOST_TOKEN");
  if (missing.length === 0) return;
  run.log(
    `⚠️  Merge requests also need ${missing.join(" and ")} in ${envPath}. See ${GITLAB_DOCS}`,
  );
}

async function gitLabTokenStep(
  run: PromptRun,
  envPath: string,
  instanceUrl: string,
): Promise<void> {
  const saved = readEnvFile(envPath);
  const key = gitLabTokenKey(run, { ...process.env, ...saved }, instanceUrl);
  // A code-host token serves merge requests whatever the tracker is.
  const configured =
    saved.GITLAB_CODE_HOST_TOKEN || (!process.env.GITLAB_CODE_HOST_TOKEN && saved[key]);
  if (!configured) {
    // A shell export is saved because the service does not inherit the shell.
    const exportedKey = process.env.GITLAB_CODE_HOST_TOKEN ? "GITLAB_CODE_HOST_TOKEN" : key;
    const token = process.env[exportedKey] || (await promptGitLabToken(run, key, instanceUrl));
    if (!token) return;
    saveEnvToken(envPath, exportedKey, token, run.log);
  }
  noteMissingGitLabSettings(run, envPath, instanceUrl);
}

/** Whether the checkout's pull-request host is GitHub (a GitHub origin, or the workspace's repos). */
export async function hasGitHubPullRequestHost(run: PromptRun): Promise<boolean> {
  const env = { ...process.env, ...readEnvFile(workspaceEnvPath(run.workspaceDir)) };
  return (await pullRequestHost(run, env))?.provider === "github";
}

/**
 * Handle the pull-request token step for a checkout on a host other than
 * GitHub.
 *
 * @returns False when the GitHub step applies (GitHub, or no host to detect)
 */
export async function nonGitHubTokenStep(run: PromptRun): Promise<boolean> {
  const envPath = workspaceEnvPath(run.workspaceDir);
  const host = await pullRequestHost(run, { ...process.env, ...readEnvFile(envPath) });
  if (!host || host.provider === "github") return false;
  if (host.provider === "gitlab") {
    await gitLabTokenStep(run, envPath, host.instanceUrl);
  } else if (host.provider === "bitbucket") {
    run.log(
      `\n📦 Bitbucket pull requests need BITBUCKET_TOKEN in ${envPath}. See ${BITBUCKET_DOCS}`,
    );
  } else {
    run.log(
      `\n📦 Pull requests can't be opened for ${host.hostname}; the branch is pushed only (self-managed GitLab: set GITLAB_CODE_HOST_URL).`,
    );
  }
  return true;
}
