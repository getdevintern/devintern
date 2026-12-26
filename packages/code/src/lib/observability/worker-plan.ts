/**
 * "What this worker will do" section of `devintern worker doctor`: the work
 * the worker picks up, what it does on GitHub/GitLab per repository, which
 * agent account it runs on, and the limits in effect.
 *
 * Derived from the loaded workspace config and environment only: no network
 * calls and no secret values. {@link deriveWorkerPlan} and
 * {@link renderWorkerPlan} are pure; {@link collectWorkerPlan} gathers the
 * local inputs (env files, relay state, agent login files). The gates mirror
 * the worker's own wiring:
 *
 * - GitHub follow-ups (review feedback, @mentions, CI fixes, conflicts,
 *   auto-merge) run only with GitHub credentials for the repo
 *   (`hasFleetGitHubCredentials` / `fleetGitHubTokenForRepo` in
 *   `workspace/fleet-event-acquirers.ts`); the custom GitHub App counts only
 *   when the relay does not deliver the events.
 * - GitLab follow-ups need a code-host profile (`resolveGitLabCodeHostConfig`);
 *   GitLab has no @mention handling or auto-merge, and resolves conflicts
 *   only in `auto` mode (`workspace/gitlab-fleet-events.ts`).
 * - PR creation comes from `--create-pr` in `[defaults].worker_task_args`
 *   (tracker, error-monitor, and ad-hoc tasks) or `open_pr = true` on an automation,
 *   and the code-host client in `code-host/manager.ts`.
 * - `[workspace].mode = "automations_only"` (`isAutomationsOnly`) turns all
 *   of the above off, along with tracker polling, error monitors, estimations, and
 *   the relay ({@link AUTOMATIONS_ONLY_DISABLED_HANDLERS}).
 */

import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { DEFAULT_HARNESS_NAME, getHarness } from "@devintern/agent-harness";
import {
  parseGitLabHostAliases,
  parseGitRemoteUrl,
  resolveGitLabCodeHostConfig,
} from "../code-host";
import { followUpsUseCustomGitHubApp } from "../code-host/github/app-setup";
import { agentStartMaxAttempts } from "../agent/agent-start-failure";
import { CREATE_PR_PATTERN } from "../automation/config";
import { hasGitHubRelayRouting, loadRelayState } from "../relay/state";
import { gitHubSlugFromRemote, parseWorkspaceConfig } from "../workspace/config";
import type { ErrorMonitorConfig, RepoConfig, WorkspaceConfig } from "../workspace/config";
import { repoMaxOpenPrs } from "../workspace/config-open-pr-limit";
import { resolveOpenPrScope } from "../workspace/open-pr-target";
import { buildFleetEventEnv } from "../workspace/env";
import { workerWorkspaceView } from "../workspace/manual-only";
import {
  AUTOMATIONS_ONLY_DISABLED_HANDLERS,
  AUTOMATIONS_ONLY_REASON,
  isAutomationsOnly,
} from "../workspace/worker-mode";
import type { WorkerMode } from "../workspace/worker-mode";
import { workspaceConfigPath } from "../workspace/paths";
import { fleetTaskArgs } from "../workspace/fleet-executor";
import { formatTimeWindow } from "../worker/schedule";
import { jobMemoryPercent } from "../worker/job-cgroup";
import { resolveGitHubAuth } from "@devintern/task-trackers";

type Env = Record<string, string | undefined>;

/** Default `AGENT_HARNESS_TIMEOUT_MINUTES` used by every agent run. */
const DEFAULT_AGENT_TIMEOUT_MINUTES = 60;

/** Longest tracker query shown in the text output. */
const MAX_QUERY_LENGTH = 70;

/** Whether one behavior is on, and the setting or credential that decides it. */
export interface PlanCapability {
  enabled: boolean;
  /** Plain reason, e.g. `ci_failure_fix = false` or `no GITHUB_TOKEN`. */
  reason: string;
}

/** What the worker does on one repository's code host. */
export interface RepoPlan {
  name: string;
  host: "github" | "gitlab" | "bitbucket" | "other";
  /** `owner/repo` (GitHub) or project path (GitLab, Bitbucket). */
  project?: string;
  /** Code-host credential the worker uses here (name only, never the value). */
  credential?: string;
  /** Credential gating every follow-up below, when one is missing. */
  missingCredential?: string;
  openPrs: PlanCapability;
  reviewFeedback: PlanCapability;
  mentions: PlanCapability;
  ciFixes: PlanCapability;
  conflictResolution: PlanCapability;
  autoMerge: PlanCapability;
  /** How PR events reach the worker: `relay` (polling as fallback) or `polling`. */
  events?: "relay" | "polling";
}

/** One tracker source the worker polls. */
export interface PlanTrackerSource {
  tracker: string;
  /** `[[teams]]` name; absent for `[defaults]`. */
  team?: string;
  /** Fixed destination repo of a team; absent when tasks are routed. */
  repo?: string;
  query: string;
}

/** Agent account kind as far as local, secret-free signals tell. */
export type AgentAccountType =
  | "subscription"
  | "chatgpt"
  | "api-key"
  | "bedrock"
  | "vertex"
  | "unknown";

/** Account one harness in the chain runs on. */
export interface AgentAccount {
  harness: string;
  type: AgentAccountType;
  /** Where the answer came from (env var name or file path); never a value. */
  source?: string;
  /** Extra fact worth knowing, e.g. an API key variable also being set. */
  note?: string;
}

/** Structured "What this worker will do" section (also in `--json` as `plan`). */
export interface WorkerPlan {
  /** `[workspace].mode`. */
  mode: WorkerMode;
  /** Handlers the mode turns off ("off (automations-only mode)"); empty in `full`. */
  disabledByMode: string[];
  work: {
    trackerSources: PlanTrackerSource[];
    automations: { total: number; enabled: number; openPr: number };
    sentryMonitors: { total: number; enabled: number };
    datadogMonitors: { total: number; enabled: number };
    /** `devintern worker add` tasks are always accepted. */
    adHocTasks: true;
    /** CLI flags tracker, error-monitor, and ad-hoc tasks run with. */
    taskArgs: string[];
    pollIntervalSeconds: number;
  };
  repos: RepoPlan[];
  agent: { harnessChain: string[]; accounts: AgentAccount[] };
  limits: {
    maxConcurrency: number;
    maxConcurrencyPerRepo: number;
    /** Systemd service memory budget and per-job cap; `enforced` is Linux-only. */
    memory: {
      enforced: boolean;
      highPercent: number;
      maxPercent: number;
      jobMaxPercent: number;
    };
    agentStartMaxAttempts: number;
    agentTimeoutMinutes: number | null;
    /** `null` when `[worker.schedule]` is unset: pickup any time. */
    quietHours: { active: string[]; blocked: string[]; timezone?: string } | null;
    /** Per-day caps (`max_runs_per_day`, `max_agent_minutes_per_day`); `null` when unset. */
    dailyCaps: { maxRunsPerDay: number | null; maxAgentMinutesPerDay: number | null };
    /** `max_open_prs` per repository that enforces it; absent when none does. */
    openPrs?: Record<string, number>;
    /** Usage limits are detected; the harness waits until reset or fails over. */
    usageLimits: "detected-and-waited-out";
  };
}

/** Inputs of {@link deriveWorkerPlan}; everything already read from disk. */
export interface WorkerPlanInput {
  config: WorkspaceConfig;
  /** Workspace environment (process env with the workspace `.env` on top). */
  env: Env;
  /** Per-repo follow-up environment (`buildFleetEventEnv`), keyed by repo name. */
  repoEnvs: Record<string, Env>;
  /** Relay state: whether GitHub events arrive through the hosted App, and for which slugs. */
  relay: { usesHostedApp: boolean; routedSlugs: string[] };
  accounts: AgentAccount[];
  platform: NodeJS.Platform;
}

function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

function on(reason: string): PlanCapability {
  return { enabled: true, reason };
}

function off(reason: string): PlanCapability {
  return { enabled: false, reason };
}

/** Canonical harness names from an `AGENT_HARNESS` chain value. */
export function harnessChain(value: string | undefined): string[] {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => getHarness(name)?.name ?? name);
  return names.length > 0 ? [...new Set(names)] : [DEFAULT_HARNESS_NAME];
}

function trackerSources(config: WorkspaceConfig): PlanTrackerSource[] {
  if (config.teams.length > 0) {
    return config.teams.map((team) => ({
      tracker: team.tracker,
      team: team.name,
      ...(team.repo ? { repo: team.repo } : {}),
      query: team.taskQuery ?? "",
    }));
  }
  if (!config.defaults.taskQuery || !config.defaults.tracker) return [];
  return [{ tracker: config.defaults.tracker, query: config.defaults.taskQuery }];
}

function hasCustomGitHubApp(env: Env): boolean {
  return Boolean(
    env.GITHUB_APP_ID && (env.GITHUB_APP_PRIVATE_KEY_PATH || env.GITHUB_APP_PRIVATE_KEY_BASE64),
  );
}

/** Why PRs would (not) be opened, before the credential check. */
function prSource(config: WorkspaceConfig, repo: RepoConfig, taskArgs: string[]): PlanCapability {
  const createPr = taskArgs.some((arg) => CREATE_PR_PATTERN.test(arg));
  // An automation without `repo` runs against the only repo of a one-repo
  // workspace (`worker-scheduled-acquirers.ts`), so it counts for that repo.
  const soleRepo = config.repos.length === 1;
  const prAutomations = config.automations.filter(
    (automation) =>
      automation.enabled &&
      automation.openPr &&
      (automation.repo === repo.name || (!automation.repo && soleRepo)),
  ).length;
  const reasons: string[] = [];
  if (createPr) reasons.push("worker_task_args has --create-pr");
  if (prAutomations > 0) reasons.push(`${count(prAutomations, "automation")} with open_pr = true`);
  return reasons.length > 0
    ? on(reasons.join("; "))
    : off("worker_task_args has no --create-pr and no automation for this repo has open_pr = true");
}

function conflictCapability(config: WorkspaceConfig, gitlab: boolean): PlanCapability {
  const mode = config.workspace.conflictResolution;
  if (mode === "disabled") return off("conflict_resolution = disabled");
  if (gitlab && mode !== "auto") return off(`conflict_resolution = ${mode} (GitLab needs auto)`);
  return on(`conflict_resolution = ${mode}`);
}

function githubRepoPlan(
  input: WorkerPlanInput,
  repo: RepoConfig,
  slug: string,
  taskArgs: string[],
): RepoPlan {
  const { config, relay } = input;
  // Per-repo view of credentials. The worker enables the GitHub event
  // acquirers fleet-wide when any repo (or the process env) has a token
  // (`hasFleetGitHubCredentials`), but each repo's events are then read with
  // that repo's own token (`fleetGitHubTokenForRepo`), so a repo without one
  // gets no working review/mention/CI/auto-merge handling. Reporting it as off
  // matches the effective behavior.
  const env = input.repoEnvs[repo.name] ?? input.env;
  // A stored OAuth connection stands in for GITHUB_TOKEN.
  const auth = resolveGitHubAuth(env);
  const hasToken = auth !== null;
  const appCreds = hasCustomGitHubApp(env);
  // Follow-ups use the custom App only when the relay does not deliver events.
  const followUpCreds = hasToken || (!relay.usesHostedApp && appCreds);
  const userCredential = auth?.kind === "oauth" ? "GitHub connection" : "GITHUB_TOKEN";
  const credential = hasToken ? userCredential : "GitHub App credentials";
  const source = prSource(config, repo, taskArgs);
  const openPrs =
    !source.enabled || hasToken || appCreds
      ? source
      : off("no GITHUB_TOKEN or GitHub App credentials");
  const routed = relay.routedSlugs.includes(slug.toLowerCase());
  if (!followUpCreds) {
    const missing =
      relay.usesHostedApp && appCreds
        ? "no GITHUB_TOKEN (the relay-paired worker does not use the custom GitHub App for follow-ups)"
        : "no GITHUB_TOKEN";
    const gated = off(missing);
    return {
      name: repo.name,
      host: "github",
      project: slug,
      ...(appCreds ? { credential: "GitHub App credentials" } : {}),
      missingCredential: missing,
      openPrs,
      reviewFeedback: gated,
      mentions: gated,
      ciFixes: gated,
      conflictResolution: gated,
      autoMerge: gated,
    };
  }
  const autoMerge = config.workspace.autoMerge;
  return {
    name: repo.name,
    host: "github",
    project: slug,
    credential,
    openPrs,
    reviewFeedback: on("on PRs the worker opened"),
    mentions: on("from users with push access"),
    ciFixes: config.workspace.ciFailureFix
      ? on("ci_failure_fix = true")
      : off("ci_failure_fix = false"),
    conflictResolution: conflictCapability(config, false),
    autoMerge: autoMerge.enabled
      ? on(`auto_merge = true (policy ${repo.autoMergePolicy ?? autoMerge.policy})`)
      : off("auto_merge = false"),
    events: routed ? "relay" : "polling",
  };
}

function gitlabRepoPlan(
  input: WorkerPlanInput,
  repo: RepoConfig,
  project: string,
  instanceUrl: string,
  taskArgs: string[],
): RepoPlan {
  const { config } = input;
  const env = input.repoEnvs[repo.name] ?? input.env;
  const profile = resolveGitLabCodeHostConfig(instanceUrl, env as NodeJS.ProcessEnv);
  const source = prSource(config, repo, taskArgs);
  const noMentions = off("not supported on GitLab");
  const noAutoMerge = off("not supported on GitLab");
  if (!profile.ok) {
    const missing = profile.message.startsWith("GitLab code-host support is experimental")
      ? "DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST is not set"
      : profile.message.startsWith("GitLab code-host client not configured")
        ? "no GITLAB_CODE_HOST_TOKEN"
        : profile.message;
    const gated = off(missing);
    return {
      name: repo.name,
      host: "gitlab",
      project,
      missingCredential: missing,
      openPrs: source.enabled ? gated : source,
      reviewFeedback: gated,
      mentions: noMentions,
      ciFixes: gated,
      conflictResolution: gated,
      autoMerge: noAutoMerge,
    };
  }
  return {
    name: repo.name,
    host: "gitlab",
    project,
    credential: env.GITLAB_CODE_HOST_TOKEN ? "GITLAB_CODE_HOST_TOKEN" : "GITLAB_TOKEN",
    openPrs: source,
    reviewFeedback: on("on MRs the worker opened"),
    mentions: noMentions,
    ciFixes: config.workspace.ciFailureFix
      ? on("ci_failure_fix = true")
      : off("ci_failure_fix = false"),
    conflictResolution: conflictCapability(config, true),
    autoMerge: noAutoMerge,
    events: "polling",
  };
}

function otherRepoPlan(
  input: WorkerPlanInput,
  repo: RepoConfig,
  host: "bitbucket" | "other",
  project: string | undefined,
  taskArgs: string[],
): RepoPlan {
  const env = input.repoEnvs[repo.name] ?? input.env;
  const source = prSource(input.config, repo, taskArgs);
  const unsupported = off(
    host === "bitbucket" ? "not supported on Bitbucket" : "unrecognized code host",
  );
  let openPrs = source;
  if (source.enabled) {
    openPrs =
      host === "bitbucket"
        ? env.BITBUCKET_TOKEN
          ? source
          : off("no BITBUCKET_TOKEN")
        : off("unrecognized code host");
  }
  return {
    name: repo.name,
    host,
    ...(project ? { project } : {}),
    ...(host === "bitbucket" && env.BITBUCKET_TOKEN ? { credential: "BITBUCKET_TOKEN" } : {}),
    openPrs,
    reviewFeedback: unsupported,
    mentions: unsupported,
    ciFixes: unsupported,
    conflictResolution: unsupported,
    autoMerge: unsupported,
  };
}

/** Automations-only: every PR capability off, credentials notwithstanding. */
function automationsOnlyRepoPlan(plan: RepoPlan): RepoPlan {
  const gated = off(AUTOMATIONS_ONLY_REASON);
  const { missingCredential: _missing, events: _events, ...rest } = plan;
  return {
    ...rest,
    openPrs: gated,
    reviewFeedback: gated,
    mentions: gated,
    ciFixes: gated,
    conflictResolution: gated,
    autoMerge: gated,
  };
}

function repoPlan(input: WorkerPlanInput, repo: RepoConfig, taskArgs: string[]): RepoPlan {
  const plan = hostRepoPlan(input, repo, taskArgs);
  return isAutomationsOnly(input.config) ? automationsOnlyRepoPlan(plan) : plan;
}

function hostRepoPlan(input: WorkerPlanInput, repo: RepoConfig, taskArgs: string[]): RepoPlan {
  const env = input.repoEnvs[repo.name] ?? input.env;
  const slug = repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote);
  if (slug) return githubRepoPlan(input, repo, slug, taskArgs);
  const remote = parseGitRemoteUrl(repo.remote, {
    gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
  });
  if (remote?.provider === "gitlab") {
    return gitlabRepoPlan(input, repo, remote.projectPath, remote.instanceUrl, taskArgs);
  }
  if (remote?.provider === "bitbucket") {
    return otherRepoPlan(input, repo, "bitbucket", remote.projectPath, taskArgs);
  }
  return otherRepoPlan(input, repo, "other", undefined, taskArgs);
}

function agentTimeout(env: Env): number | null {
  const raw = env.AGENT_HARNESS_TIMEOUT_MINUTES;
  if (!raw) return DEFAULT_AGENT_TIMEOUT_MINUTES;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** `{ openPrs }` with each enforced `max_open_prs`, else `{}` (the field is additive). */
function openPrLimits(input: WorkerPlanInput): { openPrs?: Record<string, number> } {
  const { config, env, repoEnvs, relay } = input;
  if (isAutomationsOnly(config)) return {};
  const customApp = followUpsUseCustomGitHubApp(env, relay.usesHostedApp);
  const limits = config.repos.flatMap((repo): Array<[string, number]> => {
    const limit = repoMaxOpenPrs(config, repo);
    if (limit === undefined) return [];
    const scope = resolveOpenPrScope(repo, repoEnvs[repo.name] ?? env, { customApp });
    return "target" in scope ? [[repo.name, limit]] : [];
  });
  return limits.length > 0 ? { openPrs: Object.fromEntries(limits) } : {};
}

function monitorCounts(config: WorkspaceConfig, provider: ErrorMonitorConfig["provider"]) {
  const monitors = config.errorMonitors.filter((monitor) => monitor.provider === provider);
  return { total: monitors.length, enabled: monitors.filter((m) => m.enabled).length };
}

/**
 * Derive the "What this worker will do" summary from the workspace config and
 * environment. Pure: no I/O, no network, never reads secret values.
 */
export function deriveWorkerPlan(input: WorkerPlanInput): WorkerPlan {
  const { config, env } = input;
  const taskArgs = fleetTaskArgs(config);
  const execution = config.workspace.execution;
  const schedule = config.worker.schedule;
  const automationsOnly = isAutomationsOnly(config);
  return {
    mode: automationsOnly ? "automations_only" : "full",
    disabledByMode: automationsOnly ? [...AUTOMATIONS_ONLY_DISABLED_HANDLERS] : [],
    work: {
      trackerSources: automationsOnly ? [] : trackerSources(config),
      automations: {
        total: config.automations.length,
        enabled: config.automations.filter((a) => a.enabled).length,
        openPr: config.automations.filter((a) => a.enabled && a.openPr).length,
      },
      sentryMonitors: monitorCounts(config, "sentry"),
      datadogMonitors: monitorCounts(config, "datadog"),
      adHocTasks: true,
      taskArgs,
      pollIntervalSeconds: config.defaults.pollIntervalSeconds,
    },
    repos: config.repos.map((repo) => repoPlan(input, repo, taskArgs)),
    agent: { harnessChain: harnessChain(env.AGENT_HARNESS), accounts: input.accounts },
    limits: {
      maxConcurrency: execution.maxConcurrency,
      maxConcurrencyPerRepo: execution.maxConcurrencyPerRepo,
      memory: {
        enforced: input.platform === "linux",
        highPercent: execution.memory.highPercent,
        maxPercent: execution.memory.maxPercent,
        jobMaxPercent: jobMemoryPercent(execution),
      },
      agentStartMaxAttempts: agentStartMaxAttempts(env as NodeJS.ProcessEnv),
      agentTimeoutMinutes: agentTimeout(env),
      quietHours: schedule
        ? {
            active: schedule.active.map(formatTimeWindow),
            blocked: schedule.blocked.map(formatTimeWindow),
            ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
          }
        : null,
      dailyCaps: {
        maxRunsPerDay: execution.maxRunsPerDay ?? null,
        maxAgentMinutesPerDay: execution.maxAgentMinutesPerDay ?? null,
      },
      ...openPrLimits(input),
      usageLimits: "detected-and-waited-out",
    },
  };
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function describeSource(source: PlanTrackerSource): string {
  const where = source.team ? `team "${source.team}"` : "[defaults]";
  const target = source.repo ? ` → ${source.repo}` : "";
  const query = source.query ? `: ${truncate(source.query, MAX_QUERY_LENGTH)}` : ": no task_query";
  return `${source.tracker} ${where}${target}${query}`;
}

const ACCOUNT_LABELS: Record<AgentAccountType, string> = {
  subscription: "subscription login",
  chatgpt: "ChatGPT login",
  "api-key": "API key",
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  unknown: "unknown",
};

function describeAccount(account: AgentAccount): string {
  const source = account.source ? ` (${account.source})` : "";
  const note = account.note ? `; ${account.note}` : "";
  return `${account.harness} account: ${ACCOUNT_LABELS[account.type]}${source}${note}`;
}

const HOST_LABELS: Record<RepoPlan["host"], string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
  other: "unrecognized host",
};

function repoLines(repo: RepoPlan, pollSeconds: number, automationsOnly: boolean): string[] {
  const host = HOST_LABELS[repo.host];
  const where = repo.project ? `${host} ${repo.project}` : host;
  const credential = repo.credential ? `; ${repo.credential} set` : "";
  if (automationsOnly) {
    return [`   Repo "${repo.name}" (${where}${credential}): no PRs (${AUTOMATIONS_ONLY_REASON})`];
  }
  const lines = [`   Repo "${repo.name}" (${where}${credential}):`];
  lines.push(
    repo.openPrs.enabled
      ? `     ✓ opens PRs (${repo.openPrs.reason})`
      : `     – no PRs: ${repo.openPrs.reason}`,
  );
  const all = [
    repo.reviewFeedback,
    repo.mentions,
    repo.ciFixes,
    repo.conflictResolution,
    repo.autoMerge,
  ];
  const sameReason = all.every(
    (capability) => !capability.enabled && capability.reason === repo.reviewFeedback.reason,
  );
  if (repo.missingCredential || sameReason) {
    const followUps =
      repo.host === "gitlab"
        ? "MR review, CI or conflict"
        : "review, @mention, CI, conflict or auto-merge";
    lines.push(
      `     – no ${followUps} handling: ${repo.missingCredential ?? repo.reviewFeedback.reason}`,
    );
    return lines;
  }
  const followUps: Array<[string, PlanCapability]> = [
    ["review feedback", repo.reviewFeedback],
    ["@mentions", repo.mentions],
    ["CI fixes", repo.ciFixes],
    ["conflict resolution", repo.conflictResolution],
    ["auto-merge", repo.autoMerge],
  ];
  const enabled = followUps.filter(([, capability]) => capability.enabled);
  const disabled = followUps.filter(([, capability]) => !capability.enabled);
  if (enabled.length > 0) {
    const events =
      repo.events === "relay"
        ? "events via relay, polling as fallback"
        : `polled every ${pollSeconds}s`;
    lines.push(
      `     ✓ ${enabled.map(([label, capability]) => `${label} (${capability.reason})`).join(", ")}; ${events}`,
    );
  }
  if (disabled.length > 0) {
    lines.push(
      `     – off: ${disabled.map(([label, capability]) => `${label} (${capability.reason})`).join(", ")}`,
    );
  }
  return lines;
}

function describeQuietHours(quiet: WorkerPlan["limits"]["quietHours"]): string {
  if (!quiet) return "no quiet hours";
  const parts: string[] = [];
  if (quiet.active.length > 0) parts.push(`picks up work only ${quiet.active.join(", ")}`);
  if (quiet.blocked.length > 0) parts.push(`not ${quiet.blocked.join(", ")}`);
  const zone = quiet.timezone ?? "local time";
  return parts.length > 0 ? `quiet hours: ${parts.join(", ")} (${zone})` : "no quiet hours";
}

function describeDailyCaps(caps: WorkerPlan["limits"]["dailyCaps"]): string {
  const parts: string[] = [];
  if (caps.maxRunsPerDay !== null) parts.push(count(caps.maxRunsPerDay, "run"));
  if (caps.maxAgentMinutesPerDay !== null) {
    parts.push(`${caps.maxAgentMinutesPerDay} agent minutes`);
  }
  return parts.length > 0
    ? `at most ${parts.join(" and ")} per day (then new jobs wait until midnight)`
    : "no daily cap";
}

/** `; open pull requests: at most 2 in backend, ...`, or nothing without a limit. */
function describeOpenPrLimits(limits: Record<string, number> | undefined): string {
  if (!limits) return "";
  const parts = Object.entries(limits).map(([repo, limit]) => `${limit} in ${repo}`);
  return `; open pull requests: at most ${parts.join(", ")} (then new tickets wait)`;
}

/** Text lines of the "What this worker will do" section. Pure. */
export function renderWorkerPlan(plan: WorkerPlan): string[] {
  const { work, limits, agent } = plan;
  const automationsOnly = plan.mode === "automations_only";
  const lines = ["📋 What this worker will do:"];
  const automations =
    work.automations.total === 0
      ? "no automations"
      : `${count(work.automations.enabled, "automation")} enabled (${work.automations.openPr} with open_pr = true)`;
  const taskArgs = `tasks run with ${work.taskArgs.length > 0 ? work.taskArgs.join(" ") : "no extra flags"}`;
  if (automationsOnly) {
    lines.push(`   Mode: automations-only ([workspace].mode = "automations_only")`);
    lines.push(`   Runs: ${automations}, ad-hoc tasks from \`devintern worker add\`; ${taskArgs}`);
    for (const handler of plan.disabledByMode) {
      lines.push(`     – ${handler}: off (${AUTOMATIONS_ONLY_REASON})`);
    }
  } else {
    const sources = work.trackerSources.map(describeSource);
    lines.push(`   Tracker: ${sources.length > 0 ? sources.join("; ") : "no tracker query"}`);
    const monitors = [
      { name: "Sentry", ...work.sentryMonitors },
      { name: "Datadog", ...work.datadogMonitors },
    ]
      .filter((provider) => provider.total > 0)
      .map(({ name, enabled }) => `${count(enabled, `${name} monitor`)} enabled`);
    const monitorText = monitors.length > 0 ? monitors.join(", ") : "no error monitors";
    lines.push(
      `   Also: ${automations}, ${monitorText}, ad-hoc tasks from \`devintern worker add\`; ${taskArgs}`,
    );
  }
  for (const repo of plan.repos) {
    lines.push(...repoLines(repo, work.pollIntervalSeconds, automationsOnly));
  }
  lines.push(`   Agent: ${agent.harnessChain.join(" → ")}`);
  if (agent.accounts.length > 0) {
    lines.push(`     ${agent.accounts.map(describeAccount).join("; ")}`);
  }
  const memory = limits.memory.enforced
    ? `memory ${limits.memory.maxPercent}% of RAM for the service, ${
        limits.memory.jobMaxPercent > 0
          ? `${limits.memory.jobMaxPercent}% per job`
          : "no per-job cap"
      }`
    : "no memory budget (Linux only)";
  const timeout =
    limits.agentTimeoutMinutes === null
      ? "agent timeout invalid (AGENT_HARNESS_TIMEOUT_MINUTES)"
      : `agent timeout ${limits.agentTimeoutMinutes} min`;
  lines.push(
    `   Limits: ${limits.maxConcurrency} concurrent ${limits.maxConcurrency === 1 ? "job" : "jobs"}, ` +
      `${limits.maxConcurrencyPerRepo} per repo; ${memory}; ${timeout}; ` +
      `${limits.agentStartMaxAttempts} agent start attempts per task`,
  );
  lines.push(
    `     ${describeQuietHours(limits.quietHours)}; ${describeDailyCaps(limits.dailyCaps)}` +
      `${describeOpenPrLimits(limits.openPrs)}; ` +
      "usage limits are detected and waited out " +
      "(the next harness in the chain takes over, if any)",
  );
  return lines;
}

/** File reader used by {@link detectAgentAccount}; returns undefined when unreadable. */
export type ReadTextFile = (path: string) => string | undefined;

function defaultReadTextFile(path: string): string | undefined {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function truthy(value: string | undefined): boolean {
  return Boolean(value && !/^(0|false|no|off)$/i.test(value.trim()));
}

function codexAccount(env: Env, home: string, read: ReadTextFile): AgentAccount {
  const harness = "codex";
  if (env.CODEX_API_KEY) return { harness, type: "api-key", source: "CODEX_API_KEY" };
  const codexHome = env.CODEX_HOME || join(home, ".codex");
  const path = join(codexHome, "auth.json");
  const display = env.CODEX_HOME ? path : "~/.codex/auth.json";
  const auth = parseJsonObject(read(path));
  const envKeyNote = env.OPENAI_API_KEY ? "OPENAI_API_KEY is also set" : undefined;
  if (auth) {
    const mode = typeof auth.auth_mode === "string" ? auth.auth_mode.toLowerCase() : "";
    const tokens = auth.tokens;
    const hasTokens =
      typeof tokens === "object" &&
      tokens !== null &&
      ("refresh_token" in tokens || "access_token" in tokens);
    const hasKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0;
    if (mode.includes("chatgpt") || (!mode && hasTokens)) {
      return {
        harness,
        type: "chatgpt",
        source: display,
        ...(envKeyNote ? { note: envKeyNote } : {}),
      };
    }
    if (mode.includes("api") || hasKey) return { harness, type: "api-key", source: display };
    return { harness, type: "unknown", source: display };
  }
  if (env.OPENAI_API_KEY) return { harness, type: "api-key", source: "OPENAI_API_KEY" };
  return { harness, type: "unknown", note: `no ${display}` };
}

function claudeAccount(
  env: Env,
  home: string,
  read: ReadTextFile,
  platform: NodeJS.Platform,
): AgentAccount {
  const harness = "claude-code";
  if (truthy(env.CLAUDE_CODE_USE_BEDROCK)) {
    return { harness, type: "bedrock", source: "CLAUDE_CODE_USE_BEDROCK" };
  }
  if (truthy(env.CLAUDE_CODE_USE_VERTEX)) {
    return { harness, type: "vertex", source: "CLAUDE_CODE_USE_VERTEX" };
  }
  if (env.ANTHROPIC_API_KEY) return { harness, type: "api-key", source: "ANTHROPIC_API_KEY" };
  if (env.ANTHROPIC_AUTH_TOKEN) {
    return { harness, type: "api-key", source: "ANTHROPIC_AUTH_TOKEN" };
  }
  if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    return { harness, type: "subscription", source: "CLAUDE_CODE_OAUTH_TOKEN" };
  }
  const configDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const path = join(configDir, ".credentials.json");
  const display = env.CLAUDE_CONFIG_DIR ? path : "~/.claude/.credentials.json";
  const credentials = parseJsonObject(read(path));
  if (credentials && typeof credentials.claudeAiOauth === "object" && credentials.claudeAiOauth) {
    return { harness, type: "subscription", source: display };
  }
  return {
    harness,
    type: "unknown",
    ...(platform === "darwin" ? { note: "a login may be in the macOS keychain" } : {}),
  };
}

/**
 * Which account a harness runs on, from local env vars and login files only.
 * Reads file contents to classify them, never returns a secret value.
 */
export function detectAgentAccount(
  harness: string,
  env: Env,
  options: { home?: string; read?: ReadTextFile; platform?: NodeJS.Platform } = {},
): AgentAccount {
  const home = options.home ?? (env.HOME || homedir());
  const read = options.read ?? defaultReadTextFile;
  if (harness === "codex") return codexAccount(env, home, read);
  if (harness === "claude-code") {
    return claudeAccount(env, home, read, options.platform ?? process.platform);
  }
  return { harness, type: "unknown" };
}

/**
 * Gather the local inputs and derive the plan. Never throws: a repo whose env
 * files cannot be read falls back to the workspace environment.
 */
export function collectWorkerPlan(
  config: WorkspaceConfig,
  workspaceDir: string,
  env: Env,
): WorkerPlan {
  const repoEnvs: Record<string, Env> = {};
  for (const repo of config.repos) {
    try {
      repoEnvs[repo.name] = buildFleetEventEnv(config, repo, workspaceDir);
    } catch {
      repoEnvs[repo.name] = env;
    }
  }
  let usesHostedApp = false;
  const routedSlugs: string[] = [];
  try {
    const state = loadRelayState(workspaceDir);
    const relayUrl = env.WORKER_RELAY_URL || state?.relayUrl;
    usesHostedApp = Boolean(relayUrl && hasGitHubRelayRouting(state));
    if (usesHostedApp) {
      for (const repo of config.repos) {
        const slug = repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote);
        if (slug && hasGitHubRelayRouting(state, slug)) routedSlugs.push(slug.toLowerCase());
      }
    }
  } catch {
    // Unreadable relay state: report polling, like a worker without a relay.
  }
  const accounts = harnessChain(env.AGENT_HARNESS).map((harness) =>
    detectAgentAccount(harness, env),
  );
  return deriveWorkerPlan({
    config,
    env,
    repoEnvs,
    relay: { usesHostedApp, routedSlugs },
    accounts,
    platform: process.platform,
  });
}

/**
 * Load `workspace.toml` (only the repos the worker runs) and collect the
 * plan. Returns undefined when the config cannot be read or parsed: the
 * readiness checks already report why.
 */
export function loadWorkerPlan(
  workspaceDir: string,
  workspacePath: string | undefined,
  env: Env,
): WorkerPlan | undefined {
  try {
    const configPath = workspacePath ? resolve(workspacePath) : workspaceConfigPath(workspaceDir);
    const config = workerWorkspaceView(
      parseWorkspaceConfig(readFileSync(configPath, "utf8"), configPath),
    );
    return collectWorkerPlan(config, workspaceDir, env);
  } catch {
    return undefined;
  }
}
