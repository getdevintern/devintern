/**
 * The auto-merge part of the `GET /api/workspace` view.
 *
 * Every value is resolved with the functions the worker hands to the merge
 * gate, so the dashboard cannot disagree with it. Operator instructions and
 * `custom` rules are free text that may hold internal details: only whether
 * they are set leaves this module, plus the rules file path.
 */

import { BUILTIN_DENY_PATHS, normalizeGlob } from "../review/merge-gate";
import type { AutoMergeMethod, MergeSafetyPolicy } from "../review/merge-gate";
import {
  autoMergePathsFor,
  autoMergeRequireChecksFor,
  autoMergeReviewFor,
} from "../workspace/config-auto-merge";
import type { AutoMergeSettings, RepoConfig, WorkspaceConfig } from "../workspace/config-types";
import { isAutomationsOnly } from "../workspace/worker-mode";

/** What the merge gate applies, to the workspace or to one repository. */
export interface WorkspaceAutoMergeRulesView {
  /** Globs as the gate matches them (normalized). */
  safePaths: string[];
  /** Configured deny globs; the built-in ones are listed once, on the parent. */
  denyPaths: string[];
  reviewPaths: string[];
  policy: MergeSafetyPolicy;
  requireChecks: boolean;
  hasReviewInstructions: boolean;
  hasRules: boolean;
  /** Absolute path of the `custom` rules file, when the rules come from one. */
  rulesFile?: string;
}

/** A repository that overrides at least one `auto_merge_*` setting. */
export interface WorkspaceRepoAutoMergeView extends WorkspaceAutoMergeRulesView {
  name: string;
  /** The settings this repository sets itself. */
  overrides: string[];
}

export interface WorkspaceAutoMergeView extends WorkspaceAutoMergeRulesView {
  enabled: boolean;
  method: AutoMergeMethod;
  /** Whether the agent reviews pull requests outside the safe paths. */
  review: boolean;
  recheckOnPush: boolean;
  /** `""` when the label is disabled. */
  reviewLabel: string;
  mergedLabel: string;
  /** Deny globs that apply without being configured. */
  builtinDenyPaths: string[];
  /** Set when `[workspace].mode` turns auto-merge off whatever `enabled` says. */
  automationsOnly?: true;
  repos: WorkspaceRepoAutoMergeView[];
}

const OVERRIDE_KEYS: [keyof RepoConfig, string][] = [
  ["autoMergeDenyPaths", "deny paths"],
  ["autoMergeSafePaths", "safe paths"],
  ["autoMergeReviewPaths", "review paths"],
  ["autoMergePolicy", "policy"],
  ["autoMergeRequireChecks", "required checks"],
  ["autoMergeReviewInstructions", "review instructions"],
  ["autoMergeRules", "review rules"],
  ["autoMergeRulesFile", "review rules"],
];

function globs(patterns: string[]): string[] {
  return [...new Set(patterns.map(normalizeGlob).filter((pattern) => pattern.length > 0))];
}

function rulesView(
  settings: AutoMergeSettings,
  repo: Partial<RepoConfig>,
  workspaceDir: string,
): WorkspaceAutoMergeRulesView {
  const paths = autoMergePathsFor(settings, repo);
  const review = autoMergeReviewFor(settings, repo, workspaceDir);
  return {
    safePaths: globs(paths.safePaths),
    denyPaths: globs(paths.denyPaths),
    reviewPaths: globs(paths.reviewPaths),
    policy: review.reviewPolicy,
    requireChecks: autoMergeRequireChecksFor(settings, repo),
    hasReviewInstructions: review.reviewInstructions !== undefined,
    hasRules: review.rules !== undefined || review.rulesFile !== undefined,
    ...(review.rulesFile ? { rulesFile: review.rulesFile } : {}),
  };
}

/**
 * Describe the auto-merge rules of a validated config.
 *
 * @param config - Config parsed by the worker's loader
 * @param workspaceDir - Directory a relative rules file resolves against
 */
export function toAutoMergeView(
  config: WorkspaceConfig,
  workspaceDir: string,
): WorkspaceAutoMergeView {
  const settings = config.workspace.autoMerge;
  return {
    enabled: settings.enabled,
    method: settings.method,
    review: settings.review,
    recheckOnPush: settings.recheckOnPush,
    reviewLabel: settings.reviewLabel,
    mergedLabel: settings.mergedLabel,
    builtinDenyPaths: [...BUILTIN_DENY_PATHS],
    ...(isAutomationsOnly(config) ? { automationsOnly: true as const } : {}),
    ...rulesView(settings, {}, workspaceDir),
    repos: config.repos.flatMap((repo) => {
      const overrides = OVERRIDE_KEYS.filter(([key]) => repo[key] !== undefined).map(
        ([, label]) => label,
      );
      // The worker never merges for a `manual_only` repository.
      if (repo.manualOnly || overrides.length === 0) return [];
      return [{ name: repo.name, overrides, ...rulesView(settings, repo, workspaceDir) }];
    }),
  };
}
