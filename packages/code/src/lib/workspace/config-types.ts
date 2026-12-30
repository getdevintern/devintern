/** Parsed `workspace.toml` shapes. Parsing lives in `config.ts`, which re-exports these. */

import type { AutomationConfig, CronOrIntervalSchedule } from "../automation/config";
import type { WorkerScheduleConfig } from "../worker/schedule";
import type { EstimationConfig } from "../automation/estimation-config";
import type { AgentSelection } from "../agent/selection";
import type { AutoMergeMethod, MergeSafetyPolicy } from "../review/merge-gate";
import type { DashboardAllowedOrigin } from "../observability/dashboard-origins";
import type { DependencyMode } from "../dependencies/gate";
import type { MemoryBudgetPercentages } from "../worker/memory-budget";

/** When automatic conflict resolution on the agent's PRs runs. */
export type ConflictResolutionMode = "auto" | "scheduled" | "disabled";

/**
 * What the worker runs, from `[workspace].mode`. `full` (default) runs every
 * configured source and PR follow-up; `automations_only` runs only
 * `[[automations]]` and `devintern worker add` tasks (see `worker-mode.ts`).
 */
export type WorkerMode = "full" | "automations_only";

/** Execution isolation available in the host-concurrency release. */
export type WorkspaceExecutionIsolation = "best_effort_host";

/** Workspace-wide agent admission settings. */
export interface WorkspaceExecutionSettings {
  /** Explicit acknowledgement that concurrent jobs share the host. */
  isolation?: WorkspaceExecutionIsolation;
  /** Maximum agent jobs admitted across the workspace. */
  maxConcurrency: number;
  /** Maximum disposable-worktree task jobs admitted for one repository. */
  maxConcurrencyPerRepo: number;
  /**
   * Host-memory budget written into the generated systemd unit: percentages
   * of host RAM for `MemoryHigh`, `MemoryMax`, and `MemorySwapMax`. Applies
   * after `devintern worker service install` rewrites the unit.
   */
  memory: MemoryBudgetPercentages;
  /**
   * Per-job memory cap in percent of host RAM (`job_memory_max_percent`);
   * `0` turns it off. Unset defaults to half of `memory.maxPercent`, kept
   * below `memory.highPercent` (see `worker/job-cgroup.ts`).
   */
  jobMemoryMaxPercent?: number;
  /**
   * Agent jobs started per local calendar day (`max_runs_per_day`); unset
   * means no cap. Counted from the run records (see `worker/daily-cap.ts`).
   */
  maxRunsPerDay?: number;
  /** Agent wall-clock minutes per local calendar day (`max_agent_minutes_per_day`); unset means no cap. */
  maxAgentMinutesPerDay?: number;
}

/** Workspace-wide settings from the `[workspace]` table. */
export interface WorkspaceSettings {
  /**
   * `[workspace].mode`; unset means `full`. Read it through
   * `isAutomationsOnly` (`worker-mode.ts`), never directly.
   */
  mode?: WorkerMode;
  /** Agent execution and concurrency settings from `[workspace.execution]`. */
  execution: WorkspaceExecutionSettings;
  /** Days before a leftover (failed-run) task worktree is swept. */
  worktreesTtlDays: number;
  /** Serve the local observability dashboard from the worker process. */
  dashboard: boolean;
  /** Dashboard listen port; unset follows DASHBOARD_PORT / 4400. */
  dashboardPort?: number;
  /** Automatically ask the agent to repair failing CI on its own open PRs. */
  ciFailureFix: boolean;
  /**
   * `auto` (default) resolves merge conflicts on the agent's PRs as soon as
   * they are detected; `scheduled` queues them during polling and resolves
   * them in the configured window (see {@link WorkspaceSettings.conflictSchedule});
   * `disabled` turns automatic conflict resolution off entirely — conflicts
   * stay for manual resolution (`devintern resolve-conflicts <pr-url>`).
   */
  conflictResolution: ConflictResolutionMode;
  /**
   * Cron-or-interval window for scheduled conflict resolution (same format
   * as `[[automations]]` schedules). Set only when `conflictResolution` is
   * `"scheduled"`.
   */
  conflictSchedule?: CronOrIntervalSchedule;
  /**
   * Agent for automatic conflict resolution, from the optional
   * `conflict_resolution_harness` / `_model` / `_effort` keys. Same semantics
   * as an automation's `harness` / `model` / `effort` (see
   * `agent/selection.ts`). Omitted when none of the keys is set.
   */
  conflictAgent?: AgentSelection;
  /** Auto-merge of the agent's own PRs (off by default). */
  autoMerge: AutoMergeSettings;
  /**
   * Commit identity for hosts whose git has none (`git_author_name` +
   * `git_author_email`). Never overrides a configured git identity.
   */
  gitAuthor?: GitAuthorSetting;
}

/** `git_author_name` / `git_author_email` from `[workspace]` or a `[[repos]]` entry. */
export interface GitAuthorSetting {
  name: string;
  email: string;
}

/**
 * Auto-merge of the agent's own PRs, from the `[workspace].auto_merge*` keys.
 * Off by default. See `review/auto-merge.ts` for the gate order.
 */
export interface AutoMergeSettings {
  enabled: boolean;
  /** GitHub merge strategy (`auto_merge_method`, default `squash`). */
  method: AutoMergeMethod;
  /**
   * Ask the agent about PRs that touch paths outside `safePaths`
   * (`auto_merge_review`, default true). When false, only PRs entirely
   * inside the safe paths merge.
   */
  review: boolean;
  /** Globs safe to merge without review (`auto_merge_safe_paths`). */
  safePaths: string[];
  /** Globs that block auto-merge entirely (`auto_merge_deny_paths`). */
  denyPaths: string[];
  /**
   * Globs whose changes always go to the agent review, even when they also
   * match a safe glob (`auto_merge_review_paths`).
   */
  reviewPaths: string[];
  /**
   * Label for PRs left open for a human, removed on merge
   * (`auto_merge_review_label`, default `needs-human-review`; `""` disables).
   */
  reviewLabel: string;
  /**
   * Label added to PRs auto-merge merged, so they are easy to find
   * (`auto_merge_merged_label`, default `auto-merged`; `""` disables).
   */
  mergedLabel: string;
  /**
   * Review a PR again after new commits (`auto_merge_recheck_on_push`,
   * default false). When false, a PR the agent review decided is not
   * reviewed again on later commits (updates, conflict resolutions), which
   * saves agent tokens; a policy change still re-checks it.
   */
  recheckOnPush: boolean;
  /** Merge-safety review strictness (`auto_merge_policy`, default `strict`). */
  policy: MergeSafetyPolicy;
  /**
   * Require at least one passing CI check on a code PR's head commit
   * (`auto_merge_require_checks`, default false). Failing or pending checks
   * block either way. Omitted when the key is unset.
   */
  requireChecks?: boolean;
  /**
   * Operator rules appended to the merge-safety prompt
   * (`auto_merge_review_instructions`). Omitted when unset or empty.
   */
  reviewInstructions?: string;
  /** `custom` policy rubric text (`auto_merge_rules`). */
  rules?: string;
  /**
   * `custom` policy rubric file (`auto_merge_rules_file`) as written:
   * relative to the workspace home, `~` allowed. Read on every review.
   */
  rulesFile?: string;
  /** Agent for the merge-safety review (`auto_merge_harness` / `_model` / `_effort`). */
  agent?: AgentSelection;
}

/**
 * What a task interrupted by a usage limit does (`usage_limit_resume`):
 * `failover` to the next agent harness, or `wait` for the one it ran on.
 */
export type UsageLimitResume = "failover" | "wait";

/** Fleet-wide defaults from the `[defaults]` table. */
export interface WorkspaceDefaults {
  /** Tracker driving the fleet query (must support polling). */
  tracker: string;
  /** Tracker query the worker polls with. */
  taskQuery?: string;
  /** Extra per-task CLI flags (default `--create-pr`). */
  workerTaskArgs?: string;
  /** Labels applied to PRs created for repos that do not override them. */
  prLabels?: string[];
  /**
   * Append the DevIntern attribution footer to created PR/MR bodies (default
   * true). Repos may override with their own `pr_attribution`.
   */
  prAttribution?: boolean;
  /**
   * Workspace-relative JSON file holding the fleet-wide default pipeline
   * definition. Falls back to the built-in default when unset.
   */
  pipelineFile?: string;
  /** Seconds between tracker poll ticks. */
  pollIntervalSeconds: number;
  /**
   * How a task with dependencies waits (`dependency_mode`): `stacked` on one
   * unmerged dependency, or `merged` until every dependency PR merged.
   * Unset: resolved per repo by `resolveDependencyMode` (`stacked` for GitHub
   * repos, `merged` elsewhere).
   */
  dependencyMode?: DependencyMode;
  /** `usage_limit_resume` for tasks without a repo or team value. Unset: `failover`. */
  usageLimitResume?: UsageLimitResume;
  /**
   * `harness_quota_reserve_percent`: stop starting new runs on a harness when
   * a reported quota window is within this percentage of its limit (default
   * `10`; `0` disables). Only harnesses that report quota are affected.
   */
  harnessQuotaReservePercent?: number;
  /** `max_open_prs`: open DevIntern PRs per repository before new work waits; `0` or unset: no limit. */
  maxOpenPrs?: number;
}

/**
 * One team's tracker source from a `[[teams]]` entry.
 *
 * Teams let one fleet worker poll several boards/trackers (even several
 * boards of the same tracker type), each with its own credentials, query,
 * and cursor. Omitting `[[teams]]` keeps the single `[defaults]` behavior.
 */
export interface TeamConfig {
  /** Unique team name; namespaces cursors, dedupe, and skips (`jira:platform`). */
  name: string;
  /** Tracker driving this team's query (must support polling). */
  tracker: string;
  /** Tracker query the worker polls with for this team. */
  taskQuery?: string;
  /** Fixed destination repo. Omit when this team routes across several repos. */
  repo?: string;
  /** Optional env file with this team's credentials, relative to the workspace directory. */
  envFile?: string;
  /** Inline env overrides (highest precedence within the team). */
  env: Record<string, string>;
  /**
   * `dependency_mode` for this team's tracker tickets that have native
   * blockers; falls back to `[defaults].dependency_mode`.
   */
  dependencyMode?: DependencyMode;
  /** `usage_limit_resume` for this team's tasks; wins over the repo's. */
  usageLimitResume?: UsageLimitResume;
}

/** One managed repository from a `[[repos]]` entry. */
export interface RepoConfig {
  /** Unique name; also the directory name under `repos/` and `worktrees/`. */
  name: string;
  /**
   * Git remote URL the bare clone tracks. Empty for a `manual_only` repo
   * registered by {@link RepoConfig.path} instead.
   */
  remote: string;
  /**
   * Absolute local checkout directory of a `manual_only` repo without a
   * recognised remote (for example a fresh `git init`). Manual runs started
   * in this directory, or below it, use this entry.
   */
  path?: string;
  /** Default branch task worktrees start from; falls back to `origin/HEAD`. */
  defaultBranch?: string;
  /** Labels applied to PRs created for this repo; falls back to `defaults.pr_labels`. */
  prLabels?: string[];
  /**
   * Attribution footer on created PR/MR bodies; falls back to
   * `defaults.pr_attribution` (which defaults to on when unset).
   */
  prAttribution?: boolean;
  /**
   * Commit identity when git has none: the repo's `git_author_name` /
   * `git_author_email`, falling back to `[workspace]`.
   */
  gitAuthor?: GitAuthorSetting;
  /**
   * Workspace-relative JSON file holding this repository's pipeline override.
   * Takes precedence over the repo's checked-in `settings.json` pipeline and
   * over `[defaults].pipeline_file`.
   */
  pipelineFile?: string;
  /** Per-repo `usage_limit_resume`; wins over `[defaults]`. */
  usageLimitResume?: UsageLimitResume;
  /** Per-repo `max_open_prs`; replaces the `[defaults]` value when set (`0`: no limit here). */
  maxOpenPrs?: number;
  /** Per-repo `auto_merge_safe_paths`; replaces the workspace list when set. */
  autoMergeSafePaths?: string[];
  /** Per-repo `auto_merge_deny_paths`; replaces the workspace list when set. */
  autoMergeDenyPaths?: string[];
  /** Per-repo `auto_merge_review_paths`; replaces the workspace list when set. */
  autoMergeReviewPaths?: string[];
  /** Per-repo `auto_merge_require_checks`; replaces the workspace value when set. */
  autoMergeRequireChecks?: boolean;
  /** Per-repo `auto_merge_policy`; replaces the workspace policy when set. */
  autoMergePolicy?: MergeSafetyPolicy;
  /**
   * Per-repo `auto_merge_review_instructions`; replaces the workspace text
   * when set (`""` clears it for this repo).
   */
  autoMergeReviewInstructions?: string;
  /**
   * Per-repo `auto_merge_rules`; with `autoMergeRulesFile`, the repo's rules
   * source replaces the workspace's when either is set.
   */
  autoMergeRules?: string;
  /** Per-repo `auto_merge_rules_file` (unresolved, like the workspace key). */
  autoMergeRulesFile?: string;
  /** Optional env file path, relative to the workspace directory. */
  envFile?: string;
  /**
   * `sync_team_prs`: extend automatic base sync beyond the agent's own PRs to
   * this repo's open, non-draft, same-repo PRs authored by team members
   * (OWNER/MEMBER/COLLABORATOR/MAINTAIN). GitHub-only; requires an explicit
   * agent sandbox provider in the repo's effective env. Off by default.
   */
  syncTeamPrs?: boolean;
  /**
   * `auto_merge_team_prs`: extend auto-merge (`[workspace].auto_merge`)
   * beyond the agent's own PRs to this repo's open, non-draft, same-repo PRs
   * authored by team members (OWNER/MEMBER/COLLABORATOR/MAINTAIN). They pass
   * the same gates and policy as the agent's PRs. GitHub-only. Off by default.
   */
  autoMergeTeamPrs?: boolean;
  /** Inline env overrides (highest precedence). */
  env: Record<string, string>;
  /**
   * `manual_only`: the repo is registered for manual CLI runs from a local
   * checkout only. The worker never clones, polls, routes to, or schedules
   * work for it.
   */
  manualOnly?: boolean;
}

/** Provider-neutral base configuration for one error-monitoring project. */
export interface ErrorMonitorConfigBase {
  /** Stable source name; namespaces dedupe and worker logs. */
  id: string;
  /** Adapter discriminator. */
  provider: string;
  enabled: boolean;
  /** Repository where fixes for this monitoring project are implemented. */
  repo: string;
  /** Optional owning team, used for credentials and task execution context. */
  team?: string;
  query?: string;
  intervalSeconds: number;
  minOccurrences: number;
  maxIssuesPerTick: number;
  /** Leave a best-effort provider comment after terminal runs. */
  commentOnAction: boolean;
  envFile?: string;
  env: Record<string, string>;
}

/** Sentry-specific source settings layered on the provider-neutral base. */
export interface SentryErrorMonitorConfig extends ErrorMonitorConfigBase {
  provider: "sentry";
  organization: string;
  project: string;
  baseUrl?: string;
}

/** Datadog Error Tracking settings; a monitor watches one service. */
export interface DatadogErrorMonitorConfig extends ErrorMonitorConfigBase {
  provider: "datadog";
  service: string;
  site: import("../observability/datadog-query").DatadogSite;
  /** Datadog monitors are read-only. */
  commentOnAction: false;
}

/** Discriminated union extended by each supported monitoring adapter. */
export type ErrorMonitorConfig = SentryErrorMonitorConfig | DatadogErrorMonitorConfig;

/** One routing rule from a `[[routing.rules]]` entry. Set criteria are AND-ed; list values match any-of. */
export interface RoutingRule {
  /** Name of the repo tasks matching this rule route to. */
  repo: string;
  /** Restrict the rule to tasks acquired by this team (multi-team workspaces). */
  team?: string;
  /** Tracker project key (e.g. Jira key prefix, Linear team key). */
  project?: string;
  /** Task must carry at least one of these components. */
  components: string[];
  /** Task must carry at least one of these labels. */
  labels: string[];
}

/** Worker-scoped settings from the `[worker]` table. */
export interface WorkerSettings {
  /**
   * Working windows (quiet hours) gating new-task pickup; null when the
   * `[worker.schedule]` table is absent or empty (pickup unrestricted).
   */
  schedule: WorkerScheduleConfig | null;
  /** Update a global CLI install while idle, then restart the worker. */
  autoUpdate: boolean;
  /**
   * Restart the worker when idle after a reload changes only startup-only
   * settings (default true). Applies live.
   */
  restartOnConfigChange: boolean;
}

/** Dashboard access settings from the `[dashboard]` table. */
export interface DashboardSettings {
  /** Explicitly trusted non-loopback origins (`allowed_origins`). */
  allowedOrigins: DashboardAllowedOrigin[];
  /** Trust names `tailscale serve` proxies to the dashboard (`tailscale_autodetect`, default true). */
  tailscaleAutodetect: boolean;
  /** Who gets each permission level (`[dashboard.access]`); applies live on reload. */
  access: import("../observability/dashboard-access").DashboardAccessSettings;
}

/** Dashboard assistant settings from the optional `[assistant]` table. */
export interface AssistantSettings {
  /** Turn the assistant off without uninstalling a harness (`enabled`, default true). */
  enabled: boolean;
  /** Preferred harness (canonical name); unset follows the worker's harness chain. */
  harness?: string;
  /** Model override for assistant turns. */
  model?: string;
  /** Reasoning effort override for assistant turns. */
  effort?: import("@devintern/agent-harness").AgentEffort;
  /** Assistant turns that may run at once across all chats (`max_concurrent_turns`, default 2). */
  maxConcurrentTurns: number;
  /**
   * Run turns even when the agent sandbox does not confine the whole process
   * (`allow_unsandboxed`, default false). Turns skip permission prompts.
   */
  allowUnsandboxed?: boolean;
  /**
   * Apply the assistant's workspace config proposals as soon as they are
   * validated and stored, with the same checks as the Apply button
   * (`auto_apply`, default false). Task and automation proposals still wait
   * for a click.
   */
  autoApply?: boolean;
}

/** Plan supervisor settings from the optional `[orchestrator]` table. */
export interface OrchestratorSettings {
  /** Check each finished plan task against its brief and the contract (`conformance_review`, default true). */
  conformanceReview: boolean;
  /**
   * Supervisor turns one plan may start on its own before it asks a person
   * (`max_supervisor_turns`). Unset: sized by the plan, see
   * `effectiveMaxSupervisorTurns`.
   */
  maxSupervisorTurns?: number;
  /** Supervisor turns one plan task may use (`max_turns_per_task`, default 5). */
  maxTurnsPerTask: number;
  /** Automatic retries of a task after a temporary failure (`max_auto_retries`, default 3). */
  maxAutoRetries: number;
  /**
   * Tasks the supervisor may add to one plan on its own before it asks a person
   * (`max_added_tasks`). Unset: sized by the plan, see `effectiveMaxAddedTasks`.
   */
  maxAddedTasks?: number;
  /** Harness for supervisor turns (canonical name); unset follows the assistant's selection. */
  harness?: string;
}

/** Parsed and validated `workspace.toml`. */
export interface WorkspaceConfig {
  workspace: WorkspaceSettings;
  dashboard: DashboardSettings;
  /** Dashboard assistant (`[assistant]`); defaults apply when the table is absent. */
  assistant: AssistantSettings;
  /** Plan supervisor (`[orchestrator]`); defaults apply when the table is absent. */
  orchestrator: OrchestratorSettings;
  worker: WorkerSettings;
  /**
   * Out-of-dashboard notification delivery (`[notifications]`); absent or
   * channel-less means nothing is delivered.
   */
  notifications?: import("../notifications/delivery/config").NotificationsSettings;
  defaults: WorkspaceDefaults;
  /** Team tracker sources; empty means the single `[defaults]` fleet query. */
  teams: TeamConfig[];
  repos: RepoConfig[];
  /** Error-monitoring projects, each explicitly mapped to a repo. */
  errorMonitors: ErrorMonitorConfig[];
  routing: RoutingRule[];
  /** Rules choosing a task's implementation model (`[[model_routing.rules]]`); absent without rules. */
  modelRouting?: import("../agent/model-routing").ModelRoutingRule[];
  automations: AutomationConfig[];
  estimations: EstimationConfig[];
  /**
   * Tracker project settings from `[trackers.<tracker>.projects.<key>]`
   * (status names, story-points field), in the `settings.json` shape.
   */
  trackerSettings?: import("../../types/settings").ProjectSettings;
}
