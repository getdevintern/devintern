/**
 * Workspace-scoped readiness checks behind `devintern worker doctor`: can this
 * unattended worker acquire and run work right now?
 *
 * Checks mirror the daemon's startup path so a misconfiguration that would
 * leave the worker silently idle (bad config, missing team credentials, broken
 * queries, unreadable repos, no automation entitlement, a sandbox that cannot
 * start the agent) fails here before the daemon starts.
 *
 * Read-only by construction: nothing here writes `workspace.toml`, `.env`
 * files, or the queue/state database. Every network-touching probe is
 * injectable and is skipped under `offline`, so tests never touch the network.
 * Output reuses {@link ReadinessCheck} / `renderReadinessReport` from
 * `readiness.ts`.
 */

import { execFile } from "child_process";
import { createServer } from "net";
import { dirname, resolve } from "path";
import { existsSync, readFileSync } from "fs";
import {
  activeSandboxName,
  detectSandboxProviders,
  removedSandboxProviderMessage,
  sandboxInheritsEnclosingSandbox,
} from "@devintern/agent-harness";
import { WorkspaceConfigError, parseWorkspaceConfig } from "../workspace/config";
import { workerWorkspaceView } from "../workspace/manual-only";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  defaultDryRunQuery,
  polledSources,
  withTimeout,
} from "./polled-sources";
import type { PolledSource } from "./polled-sources";
import { automationPromptFileChecks } from "../automation/prompt";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import { buildRepoCredentialEnv, gitHubSlugFromRemote, parseEnvFile } from "../workspace/env";
import { resolveWorkspaceDir, workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { getTrackerDisplayName, githubTokenGrantHint } from "@devintern/task-trackers";
import {
  WORKER_PILOT_OFFER,
  signInCommand,
  workerLoginCommandFor,
  workspaceFlagFor,
} from "../account/worker-pilot";
import { resolveDashboardPort } from "./dashboard-port";
import { entitlementCheck } from "./worker-entitlement";
import type { WorkerEntitlementLike } from "./worker-entitlement";
import { credentialCheck, errorMessage } from "./tracker-credential-readiness";
import { defaultQueryZeroMatchHint } from "../trackers/capabilities";
import { trackerRepoNotice } from "../trackers/github/tracker-repo-notice";
import { redactUrlCredentials } from "./dashboard-workspace";
import {
  gitCredentialEnv,
  hasConfiguredCredentialHelper,
  redactGitCredentials,
} from "../utils/git-credentials";
import { codexOwnSandboxNote, collectHarnessPreflight } from "../agent/sandbox";
import { primaryHarnessName } from "../agent/selection";
import { resolveWorkerStatus } from "./dashboard-api";
import type { WorkerStatusView } from "./dashboard-api";
import type { ReadinessCheck } from "./readiness";
import { defaultCheckHarness, harnessEnvScopes } from "./harness-readiness";
import type { HarnessEnvScope } from "./harness-readiness";
import { notificationDoctorCheck } from "../notifications/delivery/doctor";
import { gitCommitIdentityCheck } from "./git-identity-readiness";
import { isAutomationsOnly } from "../workspace/worker-mode";
import { sentryCredentialChecks } from "./sentry-credential-check";
import { workSourcesCheck } from "./work-sources-readiness";
import { relayReadinessCheck } from "./relay-readiness";
import { relayRouteChecks } from "./relay-routes-readiness";
import type { FetchRelayStatus } from "./relay-routes-readiness";
import type { GitIdentityCheckInput } from "./git-identity-readiness";
import { workerLivenessCheck } from "./worker-liveness-readiness";
import { ciPermissionChecks } from "./ci-permission-readiness";
import type { CiPermissionDoctorDeps } from "./ci-permission-readiness";
import { probePullRequestAccess } from "./repo-pr-probe";
import type { PrProbeOutcome } from "./repo-pr-probe";
import { gitPushDryRun, readRepoPermissions } from "./repo-push-probe";
import { githubCredentialChecks, repoAccessAwaitingSignIn } from "./github-credential-check";
import { repoFailureHint } from "./github-token-readiness";
import type { PushProbeOutcome } from "./repo-push-probe";
import { githubTokenEnv } from "../code-host/github/auth";

type Env = Record<string, string | undefined>;

/** Per-probe timeout for query dry-runs and repository checks. */

export type { WorkerEntitlementLike } from "./worker-entitlement";
export { entitlementCheck } from "./worker-entitlement";
export { workerDoctorClosingLine } from "./worker-liveness-readiness";
export { defaultCheckHarness } from "./harness-readiness";

/** Outcome of one repository access probe. */
export type RepoAccessResult = { ok: true; detail?: string } | { ok: false; reason: string };

export interface WorkerDoctorOptions {
  /** Explicit `workspace.toml` path (`--workspace`). */
  workspacePath?: string;
  /** Skip every network-touching probe (`--offline`). */
  offline?: boolean;
  /** `worker init --no-relay`: never suggest connecting through the relay. */
  noRelay?: boolean;
  /** Send a test message through each configured notification channel (`--test-notifications`). */
  testNotifications?: boolean;
}

export interface WorkerDoctorDeps extends CiPermissionDoctorDeps {
  /** Environment of the doctor process. Defaults to `process.env`. */
  processEnv?: Env;
  /** Workspace home when `--workspace` is not given. */
  resolveWorkspaceDir?: () => string;
  /** Count tasks matching a query against one tracker with explicit credentials. */
  dryRunQuery?: (tracker: string, env: Env, query: string) => Promise<number>;
  /** Authenticated call that proves a source's tracker credentials are accepted (throws when rejected). */
  probeCredentials?: (tracker: string, env: Env) => Promise<void>;
  /** Verify a repository's remote is reachable and readable with the configured credentials. */
  checkRepoAccess?: (repo: RepoConfig, env: Env) => Promise<RepoAccessResult>;
  /** Automation entitlement for the workspace (license, trial, or grace). */
  checkEntitlement?: (workspaceDir: string) => Promise<WorkerEntitlementLike>;
  /** Agent harness chain check over the composed workspace environment. */
  checkHarness?: (env: Env, scopes: HarnessEnvScope[]) => Promise<ReadinessCheck>;
  /** Sandbox provider check over the composed workspace environment. */
  checkSandbox?: (env: Env) => Promise<ReadinessCheck>;
  /** Which identity the worker's commits will carry (see `git-identity-readiness.ts`). */
  checkGitIdentity?: (input: GitIdentityCheckInput) => Promise<ReadinessCheck>;
  /** True when the TCP port is already bound on the dashboard host. */
  isPortInUse?: (port: number) => Promise<boolean>;
  /** Whether the relay offers "Sign in with GitHub"; defaults to asking it. */
  githubOAuthSupport?: (relayUrl: string) => Promise<"yes" | "no" | "unknown">;
  /** `GET /v1/status` behind the Relay routes check (one call per run). */
  fetchRelayStatus?: FetchRelayStatus;
  /** Timeout for each query/repository probe. */
  probeTimeoutMs?: number;
  /** Liveness of a worker already running on this workspace (lock file, local only). */
  workerStatus?: (workspaceDir: string) => WorkerStatusView;
  /**
   * Pid of the process serving a DevIntern dashboard on `port` (from
   * `GET /api/worker`); `undefined` when nothing answers like a dashboard.
   */
  dashboardServerPid?: (port: number) => Promise<number | undefined>;
  /** Side effects of notification channels (env is replaced by the workspace env). */
  notificationChannelDeps?: Parameters<typeof notificationDoctorCheck>[3];
}

/** Timeout for asking a busy dashboard port who owns it. */
const DASHBOARD_PROBE_TIMEOUT_MS = 2_000;

/** Default ownership probe: `serverPid` from the loopback dashboard's `/api/worker`. */
async function defaultDashboardServerPid(port: number): Promise<number | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/worker`, {
      signal: AbortSignal.timeout(DASHBOARD_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("serverPid" in body)) return undefined;
    return typeof body.serverPid === "number" ? body.serverPid : undefined;
  } catch {
    return undefined;
  }
}

/** Default liveness: the same lock lookup `devintern worker status` uses. */
function defaultWorkerStatus(workspaceDir: string): WorkerStatusView {
  return resolveWorkerStatus(workspaceDir);
}

function plural(count: number, noun: string, pluralNoun = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : pluralNoun}`;
}

/**
 * Hint for a Markdown source whose `MARKDOWN_TASKS_DIR` folder does not exist:
 * the fix is the folder, not `task_query`. Resolved against this process's
 * cwd, the same way the Markdown client resolves it.
 */
function missingMarkdownTasksDirHint(tracker: string, env: Env): string | undefined {
  const dir = env.MARKDOWN_TASKS_DIR;
  if (tracker !== "markdown" || !dir) return undefined;
  const absolute = resolve(dir);
  if (existsSync(absolute)) return undefined;
  return `Create the folder ${absolute}, or set MARKDOWN_TASKS_DIR to an existing folder that holds the task files`;
}

/**
 * Environment for a non-interactive git probe. HTTPS prompts are disabled via
 * GIT_TERMINAL_PROMPT/GIT_ASKPASS; SSH remotes get `BatchMode=yes` so ssh fails
 * fast instead of reading a key passphrase or host-key confirmation from
 * /dev/tty. A user-supplied GIT_SSH_COMMAND or GIT_SSH is left untouched.
 */
export function gitProbeEnv(env: Env): Env {
  const probeEnv: Env = { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" };
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH) {
    probeEnv.GIT_SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=10";
  }
  return probeEnv;
}

/** Longest stderr excerpt kept in a repository failure detail. */
const MAX_GIT_CAUSE_LENGTH = 200;

/** Lines that name a specific failure, as opposed to git's trailing advice. */
const GIT_CAUSE_LINE = /^(fatal:|error:|ssh:|remote:|.*Permission denied)/i;

/** Git's generic follow-up after the real error ("Could not read from remote repository." …). */
const GIT_BOILERPLATE_LINE =
  /could not read from remote repository|make sure you have the correct access rights|and the repository exists/i;

/**
 * Decoration lines with no content, such as GitLab's `remote: ` /
 * `remote: =====` banner around the real `remote: ERROR: …` line.
 */
const GIT_BANNER_LINE = /^(remote:)?[\s=*_-]*$/i;

/**
 * Pick the most specific cause from `git ls-remote` stderr. Git prints the
 * real error first and generic access-rights advice last, so the first
 * `fatal:`/`error:`/`ssh:`/`Permission denied` line that is not boilerplate
 * wins; otherwise the first non-empty line. Banner lines that are only a
 * `remote:` prefix or a `=`/`-` rule are skipped. URL userinfo is stripped and the
 * result is one bounded line. Exported for tests.
 */
export function gitFailureCause(stderr: string): string | undefined {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !GIT_BANNER_LINE.test(line));
  const chosen =
    lines.find((line) => GIT_CAUSE_LINE.test(line) && !GIT_BOILERPLATE_LINE.test(line)) ?? lines[0];
  if (!chosen) return undefined;
  const redacted = redactUrlCredentials(chosen).replace(/\s+/g, " ");
  return redacted.length > MAX_GIT_CAUSE_LENGTH
    ? `${redacted.slice(0, MAX_GIT_CAUSE_LENGTH - 1)}…`
    : redacted;
}

/**
 * Run `git ls-remote` without prompting for credentials, with the same
 * code-host HTTPS credentials the worker's own clone and fetch get (see
 * `gitCredentialEnv`). Exported for tests.
 */
export function gitLsRemote(
  remote: string,
  env: Env,
  timeoutMs: number,
): Promise<RepoAccessResult> {
  const args = ["ls-remote", "--exit-code", remote, "HEAD"];
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      args,
      {
        env: gitCredentialEnv(args, gitProbeEnv(env)),
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      },
      (error, _stdout, stderr) => {
        if (!error) {
          resolvePromise({ ok: true, detail: "remote reachable" });
          return;
        }
        const detail = gitFailureCause(redactGitCredentials(String(stderr), env));
        const cause = error.killed
          ? `timed out after ${timeoutMs / 1000}s`
          : `exited ${error.code ?? "with an error"}`;
        resolvePromise({
          ok: false,
          reason: `git ls-remote ${cause}${detail ? `: ${detail}` : ""}`,
        });
      },
    );
  });
}

/** Injectable network probes for {@link createDefaultRepoAccessCheck} (tests). */
export interface RepoAccessProbes {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  lsRemote?: (remote: string, env: Env, timeoutMs: number) => Promise<RepoAccessResult>;
  /** Whether git has its own credential helper for a URL (default: ask git). */
  hasHelper?: (url: string, env: Env) => boolean;
  /** Dry-run push with the worker's git credentials (default: {@link gitPushDryRun}). */
  pushDryRun?: (remote: string, env: Env, timeoutMs: number) => Promise<PushProbeOutcome>;
  /** Whether the token may open pull requests (default: {@link probePullRequestAccess}). */
  prProbe?: (slug: string, token: string, timeoutMs: number) => Promise<PrProbeOutcome>;
}

/**
 * Default repository probe. GitHub remotes with a token are checked through
 * the REST API (the same credentials the worker's mention/CI sweeps use) and
 * with `git ls-remote`, which gets GITHUB_TOKEN the same way the worker's
 * clone, fetch, and push do. When the API can see the repository but git is
 * refused, the reason names the cause: a configured credential helper that
 * takes precedence over GITHUB_TOKEN, or a token without contents access.
 * Everything else uses `git ls-remote` only.
 */
export function createDefaultRepoAccessCheck(
  timeoutMs: number,
  probes: RepoAccessProbes = {},
): (repo: RepoConfig, env: Env) => Promise<RepoAccessResult> {
  const fetchFn = probes.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const lsRemote = probes.lsRemote ?? gitLsRemote;
  const hasHelper =
    probes.hasHelper ?? ((url: string, env: Env) => hasConfiguredCredentialHelper(url, env));
  const pushDryRun =
    probes.pushDryRun ??
    ((remote: string, env: Env, ms: number) =>
      gitPushDryRun(remote, (args) => gitCredentialEnv(args, gitProbeEnv(env)), ms));
  const prProbe =
    probes.prProbe ??
    ((slug: string, token: string, ms: number) => probePullRequestAccess(slug, token, ms, fetchFn));
  return async (repo, repoEnv) => {
    const slug = gitHubSlugFromRemote(repo.remote);
    // Probe with the stored GitHub connection when no GITHUB_TOKEN is set.
    const env = slug ? await githubTokenEnv(repoEnv) : repoEnv;
    const token = env.GITHUB_TOKEN;
    if (slug && token) {
      // In parallel: the caller bounds the whole check with one timeout.
      const [response, git, push, pr] = await Promise.all([
        fetchFn(`https://api.github.com/repos/${slug}`, {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "User-Agent": "devintern-worker-doctor",
          },
          signal: AbortSignal.timeout(timeoutMs),
        }),
        lsRemote(repo.remote, env, timeoutMs),
        pushDryRun(repo.remote, env, timeoutMs).catch((error: unknown): PushProbeOutcome => ({
          status: "unknown",
          reason: errorMessage(error),
        })),
        prProbe(slug, token, timeoutMs).catch((error: unknown): PrProbeOutcome => ({
          status: "unknown",
          reason: errorMessage(error),
        })),
      ]);
      if (!response.ok) {
        return {
          ok: false,
          reason: `GitHub API ${response.status} for ${slug}${
            response.status === 404 ? " (missing or not visible to GITHUB_TOKEN)" : ""
          }`,
        };
      }
      // `permissions` is the token owner's role; the dry run is what the token itself may do.
      const permissions = await readRepoPermissions(response);
      const pushDenied = permissions?.push === false || push.status === "denied";
      // A refused clone names its own cause (helper precedence, Contents access);
      // a clone that only timed out says less than a definite push denial.
      if (!git.ok && !(pushDenied && /timed out/.test(git.reason))) {
        return {
          ok: false,
          reason: gitRefusedReason(
            slug,
            git.reason,
            hasHelper("https://github.com", gitProbeEnv(env)),
          ),
        };
      }
      if (pushDenied) {
        const cause = push.status === "denied" ? ` (dry-run push: ${push.reason})` : "";
        return {
          ok: false,
          reason: `GITHUB_TOKEN can read ${slug} but cannot push branches or open pull requests${cause}`,
        };
      }
      if (pr.status === "denied") {
        return {
          ok: false,
          reason:
            `GITHUB_TOKEN can push to ${slug} but cannot open pull requests (GitHub: ${pr.reason}). ` +
            `Grant Pull requests: Read and write. ${githubTokenGrantHint(slug)}`,
        };
      }
      const prAllowed = pr.status === "allowed";
      if (push.status === "ok") {
        return {
          ok: true,
          detail: prAllowed
            ? `GitHub ${slug} readable and writable (push verified, pull requests allowed)`
            : `GitHub ${slug} readable and writable (push verified); pull requests not verified (${(pr as { reason: string }).reason})`,
        };
      }
      return {
        ok: true,
        detail: `GitHub ${slug} readable; push not verified (${push.reason})${prAllowed ? "; pull requests allowed" : ""}`,
      };
    }
    return lsRemote(repo.remote, env, timeoutMs);
  };
}

/** Why git was refused a repo the API can see: the user's helper answered first, or the token lacks Contents access. */
function gitRefusedReason(slug: string, gitReason: string, userHelper: boolean): string {
  const fix = userHelper
    ? "A git credential helper configured for github.com takes precedence over GITHUB_TOKEN: sign it in again (for example `gh auth login`), or remove it so DevIntern uses GITHUB_TOKEN"
    : `Git used GITHUB_TOKEN and was refused. ${githubTokenGrantHint(slug)}`;
  return `GITHUB_TOKEN can read ${slug} through the API, but git cannot clone it (${gitReason}). ${fix}`;
}

/** Default entitlement probe: the same automation check the daemon gates on. */
async function defaultCheckEntitlement(workspaceDir: string): Promise<WorkerEntitlementLike> {
  const [{ checkLicense }, { loadSupabaseConfig }, { workspaceCodeStateDir }] = await Promise.all([
    import("@devintern/license-check"),
    import("../cli/bootstrap"),
    import("../workspace/paths"),
  ]);
  return checkLicense({
    productKey: "devintern/code",
    supabaseConfig: loadSupabaseConfig(workspaceCodeStateDir(workspaceDir)),
    requireAutomation: true,
    allowTrial: true,
    // Doctor runs in a terminal or for an agent setting up, not as the daemon.
    setup: true,
    loginCommand: "devintern worker login",
  });
}

/**
 * Default sandbox check: the same verdict `devintern sandbox` reports as
 * "next run fails", plus the harness CLI preflight through the provider.
 */
export async function defaultCheckSandbox(env: Env): Promise<ReadinessCheck> {
  const label = "Agent sandbox";
  const configured = env.AGENT_SANDBOX || "none";
  const hint =
    "Set AGENT_SANDBOX in the workspace .env to none, auto, native, nono, docker, or container; run `devintern sandbox` for setup steps";
  const removed = removedSandboxProviderMessage(configured);
  if (removed) {
    return { id: "sandbox", label, status: "fail", detail: `${configured}: ${removed}`, hint };
  }
  const primaryHarness = primaryHarnessName(env.AGENT_HARNESS);
  const codexHint =
    "Load the bwrap AppArmor profile (https://devintern.com/docs/code/sandboxing#native-sandbox-on-ubuntu-2310-and-later) or set AGENT_SANDBOX=nono";
  const codexCheck = async (
    detections?: Awaited<ReturnType<typeof detectSandboxProviders>>,
  ): Promise<ReadinessCheck | undefined> => {
    if (process.platform !== "linux" || primaryHarness !== "codex") return undefined;
    const note = codexOwnSandboxNote(
      detections ?? (await detectSandboxProviders()),
      configured,
      primaryHarness,
      process.platform,
      activeSandboxName(),
    );
    if (!note?.fails) return undefined;
    return {
      id: "sandbox",
      label,
      status: "fail",
      detail: `${configured}: ${note.message}`,
      hint: codexHint,
    };
  };
  if (configured === "none") {
    const codex = await codexCheck().catch(() => undefined);
    if (codex) return codex;
    return { id: "sandbox", label, status: "ok", detail: "none (agents run unsandboxed)" };
  }
  try {
    const detections = await detectSandboxProviders();
    const activeSandbox = activeSandboxName();
    const codex = await codexCheck(detections);
    if (codex) return codex;
    if (configured !== "auto") {
      const chosen = detections.find((d) => d.provider.name === configured);
      if (!chosen) {
        const valid = ["none", "auto", ...detections.map((d) => d.provider.name)].join(", ");
        return {
          id: "sandbox",
          label,
          status: "fail",
          detail: `unknown provider "${configured}" (valid: ${valid})`,
          hint,
        };
      }
      if (!chosen.detection.available) {
        return {
          id: "sandbox",
          label,
          status: "fail",
          detail: `${configured} is not usable on this machine: ${chosen.detection.reason ?? "unavailable"}`,
          hint: `Finish the ${configured} setup (see \`devintern sandbox\`) or change AGENT_SANDBOX`,
        };
      }
    }
    const preflight = await collectHarnessPreflight(
      configured,
      detections,
      env.AGENT_HARNESS,
      activeSandbox,
    );
    const primary = preflight?.entries[0];
    if (primary && !primary.ok) {
      return {
        id: "sandbox",
        label,
        status: "fail",
        detail: `${preflight.provider}: ${primary.name} cannot start (${primary.reason ?? "unknown error"})`,
        hint: primary.suggestion ?? hint,
      };
    }
    const inherited =
      activeSandbox && sandboxInheritsEnclosingSandbox({ configured, activeSandbox });
    return {
      id: "sandbox",
      label,
      status: "ok",
      detail: inherited
        ? `${configured} (inherits the enclosing ${activeSandbox} sandbox)`
        : (preflight?.provider ?? configured),
    };
  } catch (error) {
    return { id: "sandbox", label, status: "fail", detail: errorMessage(error), hint };
  }
}

/** True when nothing else holds `port` on the dashboard's loopback host. */
function defaultIsPortInUse(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      resolvePromise(error.code === "EADDRINUSE" || error.code === "EACCES");
    });
    server.once("listening", () => {
      server.close(() => resolvePromise(false));
    });
    server.listen(port, "127.0.0.1");
  });
}

interface LoadedWorkspace {
  workspaceDir: string;
  configPath: string;
  config?: WorkspaceConfig;
  /** `manual_only` repos removed from {@link config}, for the work-sources hint. */
  manualOnlyRepos?: string[];
}

/** Read and parse `workspace.toml`, appending config checks. Never throws. */
function loadWorkspace(
  options: WorkerDoctorOptions,
  deps: WorkerDoctorDeps,
  checks: ReadinessCheck[],
): LoadedWorkspace {
  const workspaceDir = options.workspacePath
    ? dirname(resolve(options.workspacePath))
    : (deps.resolveWorkspaceDir ?? resolveWorkspaceDir)();
  const configPath = options.workspacePath
    ? resolve(options.workspacePath)
    : workspaceConfigPath(workspaceDir);
  const label = "Workspace config";

  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    checks.push({
      id: "workspace-config",
      label,
      status: "fail",
      detail:
        code === "ENOENT"
          ? `no workspace.toml at ${configPath}`
          : `cannot read ${configPath}: ${errorMessage(error)}`,
      hint: options.workspacePath
        ? "Pass --workspace the path of an existing, readable workspace.toml"
        : "Run `devintern worker init` (or `devintern worker scaffold`) to create the workspace",
    });
    return { workspaceDir, configPath };
  }

  try {
    const config = parseWorkspaceConfig(text, configPath);
    checks.push({
      id: "workspace-config",
      label,
      status: "ok",
      detail:
        `${plural(config.repos.length, "repo")}, ${plural(config.teams.length, "team")}, ` +
        `${plural(config.automations.length, "automation")} (${configPath})`,
    });
    // The doctor checks what the worker runs; manual-only repos are skipped.
    const manualOnlyRepos = config.repos.filter((repo) => repo.manualOnly).map((r) => r.name);
    return { workspaceDir, configPath, config: workerWorkspaceView(config), manualOnlyRepos };
  } catch (error) {
    const problems = error instanceof WorkspaceConfigError ? error.problems : [errorMessage(error)];
    for (const problem of problems) {
      checks.push({
        id: "workspace-config",
        label,
        status: "fail",
        detail: problem,
        hint: `Edit ${configPath} to fix this entry, then rerun \`devintern worker doctor\``,
      });
    }
    return { workspaceDir, configPath };
  }
}

/** One "Repository access" row per registered repository. */
async function repositoryAccessChecks(ctx: {
  config: WorkspaceConfig;
  workspaceDir: string;
  processEnv: Env;
  offline: boolean;
  noRelay?: boolean;
  timeoutMs: number;
  deps: WorkerDoctorDeps;
}): Promise<{ checks: ReadinessCheck[]; awaitingSignIn: boolean }> {
  const { config, workspaceDir, processEnv, offline, timeoutMs, deps } = ctx;
  let waits = false;
  const checkRepoAccess = deps.checkRepoAccess ?? createDefaultRepoAccessCheck(timeoutMs);
  const row = { id: "repo", label: "Repository access" } as const;
  const checks: ReadinessCheck[] = [];
  for (const repo of config.repos) {
    const name = `[[repos]] "${repo.name}" (${repo.remote})`;
    if (offline) {
      checks.push({
        ...row,
        status: "warn",
        detail: `${name}: skipped (--offline)`,
        hint: "Rerun `devintern worker doctor` without --offline to check repository access",
      });
      continue;
    }
    try {
      const env: Env = {
        ...processEnv,
        ...buildRepoCredentialEnv(repo, workspaceDir),
        DEVINTERN_WORKSPACE_DIR: workspaceDir,
        DEVINTERN_WORKSPACE_REPO: repo.name,
      };
      const result = await withTimeout(checkRepoAccess(repo, env), timeoutMs, "repository check");
      if (result.ok) {
        checks.push({
          ...row,
          status: "ok",
          detail: `${name}${result.detail ? `: ${result.detail}` : ""}`,
        });
        continue;
      }
      const awaitingSignIn = await repoAccessAwaitingSignIn(repo.remote, name, env, result.reason, {
        ...ctx,
        githubOAuthSupport: deps.githubOAuthSupport,
      });
      waits ||= awaitingSignIn !== null;
      checks.push(
        awaitingSignIn ?? {
          ...row,
          status: "fail",
          detail: `${name}: ${result.reason}`,
          hint: repoFailureHint(repo.name, result.reason),
        },
      );
    } catch (error) {
      checks.push({
        ...row,
        status: "fail",
        detail: `${name}: ${errorMessage(error)}`,
        hint: `Check the remote URL for "${repo.name}" and your network / credentials`,
      });
    }
  }
  return { checks, awaitingSignIn: waits };
}

/** Checks that need a parsed config: work sources, credentials, queries, repos. */
async function collectConfigScopedChecks(
  ctx: {
    config: WorkspaceConfig;
    workspaceDir: string;
    processEnv: Env;
    offline: boolean;
    noRelay?: boolean;
    timeoutMs: number;
    deps: WorkerDoctorDeps;
    manualOnlyRepos?: string[];
  },
  checks: ReadinessCheck[],
): Promise<void> {
  const { config, workspaceDir, processEnv, offline, timeoutMs, deps } = ctx;
  checks.push(workSourcesCheck(config, ctx.manualOnlyRepos));
  checks.push(...automationPromptFileChecks(config.automations, workspaceDir));
  checks.push(...sentryCredentialChecks(config, workspaceDir));
  const sources = polledSources(config, workspaceDir, processEnv);

  // 2. Tracker credentials per source
  const credentialed: PolledSource[] = [];
  // Sources whose credentials are present but were rejected by the probe.
  const failedProbe = new Set<PolledSource>();
  // Sources waiting for a person to connect them (Linear without a credential).
  const unconnected = new Set<PolledSource>();
  for (const source of sources) {
    const result = await credentialCheck(source, ctx);
    checks.push(result.check);
    if (result.outcome === "ok") credentialed.push(source);
    else if (result.outcome === "rejected") failedProbe.add(source);
    else if (result.outcome === "unconnected") unconnected.add(source);
  }

  // 2a. GitHub Issues in a repository the worker does not open PRs in: legitimate, so info only.
  const prRepos = config.repos.map((repo) => gitHubSlugFromRemote(repo.remote));
  for (const source of sources) {
    if (source.tracker !== "github") continue;
    const notice = trackerRepoNotice(source.env.GITHUB_REPO, prRepos);
    if (!notice) continue;
    checks.push({
      id: "tracker-repo",
      label: "Tracker repository",
      status: "ok",
      detail: `${notice} (fine if intended; otherwise fix GITHUB_REPO)`,
    });
  }

  // 3. Ready-tasks query dry-run, one API call per source
  const dryRunQuery = deps.dryRunQuery ?? defaultDryRunQuery;
  for (const source of sources) {
    if (offline) {
      checks.push({
        id: "query",
        label: "Task query",
        status: "warn",
        detail: `${source.name}: skipped (--offline)`,
        hint: "Rerun `devintern worker doctor` without --offline to dry-run the query",
      });
      continue;
    }
    if (unconnected.has(source)) {
      const tracker = getTrackerDisplayName(source.tracker);
      const team = source.team ? ` --team ${source.team.name}` : "";
      const flags = `${team}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
      checks.push({
        id: "query",
        label: "Task query",
        status: "warn",
        detail: `${source.name}: not run (${tracker} is not connected yet)`,
        hint: `Rerun \`devintern worker doctor\` after connecting ${tracker} (\`devintern worker connect ${source.tracker}${flags}\`) to dry-run the query`,
      });
      continue;
    }
    if (!credentialed.includes(source)) {
      const rejected = failedProbe.has(source);
      checks.push({
        id: "query",
        label: "Task query",
        status: "fail",
        detail: `${source.name}: not run (${rejected ? "tracker credential check failed" : "missing tracker credentials"})`,
        hint: rejected
          ? "Fix the Tracker credentials check above, then rerun `devintern worker doctor`"
          : source.credentialHint,
      });
      continue;
    }
    try {
      const count = await withTimeout(
        dryRunQuery(source.tracker, source.env, source.query),
        timeoutMs,
        "query",
      );
      checks.push({
        id: "query",
        label: "Task query",
        // 0 matches is valid (nothing is ready yet), but worth a second look.
        status: count === 0 ? "warn" : "ok",
        matches: count,
        detail: `${source.name}: ${plural(count, "task")} match${count === 1 ? "es" : ""}`,
        ...(count === 0
          ? {
              hint:
                defaultQueryZeroMatchHint(source.tracker, source.query) ??
                "The query works but matches nothing right now; the worker keeps polling. Check it selects the tasks you expect",
            }
          : {}),
      });
    } catch (error) {
      checks.push({
        id: "query",
        label: "Task query",
        status: "fail",
        detail: `${source.name}: ${errorMessage(error)}`,
        hint:
          missingMarkdownTasksDirHint(source.tracker, source.env) ??
          (source.team
            ? `Fix task_query for [[teams]] "${source.team.name}" in workspace.toml (renamed status, project, or field?)`
            : "Fix [defaults].task_query in workspace.toml (renamed status, project, or field?)"),
      });
    }
  }

  // 4. Repository access
  const repoAccess = await repositoryAccessChecks(ctx);
  checks.push(...repoAccess.checks);

  // 4a. Which GitHub credential the worker uses (after the probes, which may refresh it)
  const trackerWaits = [...unconnected].some((source) => source.tracker === "github");
  checks.push(
    ...(await githubCredentialChecks(config, {
      ...ctx,
      trackerWaits,
      repoWaits: repoAccess.awaitingSignIn,
      githubOAuthSupport: deps.githubOAuthSupport,
    })),
  );

  // 4b. CI status access (auto-merge / CI fixes only)
  if (!isAutomationsOnly(config)) {
    checks.push(...(await ciPermissionChecks({ config, workspaceDir, offline, timeoutMs, deps })));
  }
}

/**
 * Dashboard port row. A busy port is reported ok only when the dashboard on it
 * says it is served by the live worker's own process; anything else warns.
 */
async function dashboardPortCheck(
  config: WorkspaceConfig,
  workspaceEnv: Env,
  worker: WorkerStatusView,
  deps: WorkerDoctorDeps,
): Promise<ReadinessCheck> {
  const base = { id: "dashboard-port", label: "Dashboard port" } as const;
  if (!config.workspace.dashboard) {
    return { ...base, status: "ok", detail: "dashboard disabled" };
  }
  const port = resolveDashboardPort(config.workspace.dashboardPort, workspaceEnv);
  let busy = false;
  try {
    busy = await (deps.isPortInUse ?? defaultIsPortInUse)(port);
  } catch {
    busy = false;
  }
  if (!busy) return { ...base, status: "ok", detail: `127.0.0.1:${port} free` };
  if (worker.status === "running" && worker.pid !== undefined) {
    // The port may not be the worker's: dashboard settings are startup-only, so
    // an edited port, or a dashboard that failed to bind, leaves someone else on it.
    const serverPid = await (deps.dashboardServerPid ?? defaultDashboardServerPid)(port).catch(
      () => undefined,
    );
    if (serverPid === worker.pid) {
      return { ...base, status: "ok", detail: `127.0.0.1:${port} in use by the running worker` };
    }
    return {
      ...base,
      status: "warn",
      detail: `127.0.0.1:${port} is in use by another process, not the running worker (pid ${worker.pid})`,
      hint:
        "Dashboard settings take effect only at worker start: stop the process holding the port " +
        "or pick another [workspace].dashboard_port, then restart the worker",
    };
  }
  return {
    ...base,
    status: "warn",
    detail: `127.0.0.1:${port} is already in use (another worker or dashboard running?)`,
    hint: "Stop the process holding the port or set [workspace].dashboard_port in workspace.toml",
  };
}

/**
 * Run every workspace readiness check and return them in display order.
 *
 * Checks that cannot run (config failed to parse, `offline`) are reported,
 * never silently dropped, and a failing probe never stops the remaining ones.
 */
export async function collectWorkerDoctorChecks(
  options: WorkerDoctorOptions = {},
  deps: WorkerDoctorDeps = {},
): Promise<ReadinessCheck[]> {
  const processEnv = deps.processEnv ?? process.env;
  const offline = options.offline === true;
  const timeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const checks: ReadinessCheck[] = [];

  // 1. Workspace config
  const { workspaceDir, config, manualOnlyRepos } = loadWorkspace(options, deps, checks);
  const workspaceEnv: Env = { ...processEnv, ...parseEnvFile(workspaceEnvPath(workspaceDir)) };

  if (config) {
    try {
      await collectConfigScopedChecks(
        {
          config,
          workspaceDir,
          processEnv,
          offline,
          noRelay: options.noRelay,
          timeoutMs,
          deps,
          manualOnlyRepos,
        },
        checks,
      );
    } catch (error) {
      checks.push({
        id: "workspace-config",
        label: "Workspace config",
        status: "fail",
        detail: errorMessage(error),
        hint: "Check that every env_file referenced by workspace.toml exists and is readable",
      });
    }
  }

  // 4b. Git commit identity (warning only; never throws)
  const identityInput = { config, workspaceDir, processEnv: workspaceEnv, offline };
  checks.push(await (deps.checkGitIdentity ?? gitCommitIdentityCheck)(identityInput));

  // 5. Automation entitlement
  if (offline) {
    checks.push({
      id: "entitlement",
      label: "Automation entitlement",
      status: "warn",
      detail: "skipped (--offline)",
      hint: "Rerun `devintern worker doctor` without --offline to verify the license",
    });
  } else {
    const loginCommand = workerLoginCommandFor(
      options.workspacePath ?? workspaceConfigPath(workspaceDir),
    );
    const entitlementHint =
      `Run \`${signInCommand(loginCommand)}\` to start your ${WORKER_PILOT_OFFER}, ` +
      "or set LICENSE_KEY in the workspace .env (https://devintern.com/pricing)";
    try {
      const license = await (deps.checkEntitlement ?? defaultCheckEntitlement)(workspaceDir);
      checks.push(entitlementCheck(license, loginCommand, entitlementHint));
    } catch (error) {
      checks.push({
        id: "entitlement",
        label: "Automation entitlement",
        status: "fail",
        detail: errorMessage(error),
        hint: entitlementHint,
      });
    }
  }

  // 6. Harness and sandbox chain (local only). The harness check resolves CLI
  // paths from each repo's spawn env, the way the task subprocess does.
  const scopes = harnessEnvScopes(processEnv, workspaceDir, config);
  const checkHarness = deps.checkHarness ?? defaultCheckHarness;
  for (const run of [
    (env: Env) => checkHarness(env, scopes),
    deps.checkSandbox ?? defaultCheckSandbox,
  ]) {
    try {
      checks.push(await run(workspaceEnv));
    } catch (error) {
      checks.push({
        id: "sandbox",
        label: "Agent harness / sandbox",
        status: "fail",
        detail: errorMessage(error),
        hint: "Run `devintern sandbox` for details",
      });
    }
  }

  // 6b. Relay pairing (local state only; runs under --offline too), then
  // whether the relay holds a route for each connected integration.
  checks.push(relayReadinessCheck(workspaceDir, config));
  if (!offline && !options.noRelay) {
    checks.push(
      ...(await relayRouteChecks({
        config,
        workspaceDir,
        processEnv,
        timeoutMs,
        fetchStatus: deps.fetchRelayStatus,
      })),
    );
  }

  // 7. Worker liveness (local lock file only; runs under --offline too)
  let worker: WorkerStatusView = { status: "stopped" };
  try {
    worker = (deps.workerStatus ?? defaultWorkerStatus)(workspaceDir);
  } catch {
    // Unreadable lock: report as before, without a Worker row.
  }
  const workerCheck = workerLivenessCheck(worker);
  if (workerCheck) checks.push(workerCheck);

  // 8. Dashboard port (warning only: the worker continues without it)
  if (config) checks.push(await dashboardPortCheck(config, workspaceEnv, worker, deps));

  // 9. Notification delivery channels (warning only; never throws)
  if (config) {
    checks.push(
      await notificationDoctorCheck(config, workspaceEnv, options, deps.notificationChannelDeps),
    );
  }

  return checks;
}
