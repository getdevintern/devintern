import type { fetchWithRetry as sharedFetchWithRetry } from "@devintern/utils";
import type { RemotePushRejection } from "./git-push-rejection";

/** Options accepted by {@link UtilsSurface.executeGitCommand}. */
export type GitOptions =
  | {
      verbose?: boolean;
      cwd?: string;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
    }
  | undefined;

/** Result returned by {@link UtilsSurface.executeGitCommand}. */
export interface GitCommandResult {
  success: boolean;
  output: string;
  error?: string;
}

/**
 * Optional execution preferences a task author can embed in a description:
 * which agent harness to run, which model (family/alias or exact id), and the
 * reasoning effort.
 */
export interface ExecutionPreferences {
  harness?: string;
  model?: string;
  effort?: string;
}

/** Two or more distinct values supplied for the same execution preference. */
export interface ExecutionPreferenceConflict {
  field: "harness" | "model" | "effort";
  values: string[];
}

/** Result of parsing execution preferences out of a task description. */
export interface ExtractedExecutionPreferences {
  preferences: ExecutionPreferences;
  conflicts: ExecutionPreferenceConflict[];
}

/** Public surface registered onto the shared `Utils` object by the domain modules. */
export interface UtilsSurface {
  ensureDirectoryExists(dirPath: string): void;
  formatDate(dateString: string): string;
  sanitizeFilename(filename: string): string;
  extractDomain(url: string): string;
  truncateText(text: string, maxLength: number): string;
  isValidUrl(string: string): boolean;
  formatBytes(bytes: number, decimals: number): string;
  sleep(ms: number): Promise<void>;
  retry<T>(fn: () => Promise<T>, maxRetries: number, baseDelay: number): Promise<T>;
  parseTaskKey(taskKey: string): {
    project: string;
    number: number;
    key: string;
  };
  extractTargetBranch(description: string | undefined): string | null;
  extractDependsOn(
    description: string | undefined,
    toKey?: (token: string) => string | null,
  ): string[];
  extractExecutionPreferences(description: string | undefined): ExtractedExecutionPreferences;
  generateTaskFilename(taskKey: string, extension: string): string;
  executeGitCommand(
    args: string[],
    options?: {
      verbose?: boolean;
      cwd?: string;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
    },
  ): Promise<{ success: boolean; output: string; error?: string }>;
  isGitRepository(cwd?: string): Promise<boolean>;
  getCurrentBranch(cwd?: string): Promise<string | null>;
  hasUncommittedChanges(cwd?: string): Promise<boolean>;
  stashWorkingDirectory(label: string, options?: { cwd?: string }): Promise<boolean>;
  commitChanges(
    taskKey: string,
    taskSummary: string,
    options?: {
      verbose?: boolean;
      author?: { name: string; email: string };
      cwd?: string;
      confidential?: boolean;
    },
  ): Promise<{ success: boolean; message: string; hookError?: string; configError?: string }>;
  fetchRemoteBranch(
    branch: string,
    options?: { verbose?: boolean; cwd?: string },
  ): Promise<{ success: boolean; error?: string }>;
  fetchRemoteTip(
    branch: string,
    options?: { verbose?: boolean; cwd?: string },
  ): Promise<{ success: true; commit: string } | { success: false; error?: string }>;
  pullWithoutLeftovers(
    branch: string,
    options?: { verbose?: boolean; cwd?: string },
  ): Promise<{ success: boolean; output: string; error?: string }>;
  pullLatestChanges(
    branch: string,
    options?: {
      verbose?: boolean;
      cwd?: string;
      startFromRemote?: boolean;
    },
  ): Promise<{ success: boolean; message: string }>;
  gitRefExists(ref: string, options?: { cwd?: string }): Promise<boolean>;
  remoteBranchExists(
    branch: string,
    options?: {
      verbose?: boolean;
      cwd?: string;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
    },
  ): Promise<boolean>;
  checkoutBranch(
    branch: string,
    options?: { verbose?: boolean; cwd?: string },
  ): Promise<{ success: boolean; error?: string }>;
  resolveDefaultBranch(preferredBranch?: string, options?: { cwd?: string }): Promise<string>;
  getMainBranchName(options?: { cwd?: string }): Promise<string>;
  getCachedDefaultBranch(options?: { cwd?: string }): Promise<string>;
  remoteTrackingRefMatchesHead(branch: string, options?: { cwd?: string }): Promise<boolean>;
  pushCurrentBranch(options?: {
    verbose?: boolean;
    cwd?: string;
    expectedBranch?: string;
    expectedRemoteSha?: string;
    lease?: { branch: string; sha: string };
    transientRetryDelayMs?: number;
  }): Promise<{
    success: boolean;
    message: string;
    hookError?: string;
    remoteRejection?: RemotePushRejection;
  }>;
  hasPrePushHook(cwd?: string): Promise<boolean>;
  runPrePushHookLocally(options?: { verbose?: boolean; cwd?: string }): Promise<{
    success: boolean;
    message: string;
    hookError?: string;
  }>;
  isProtectedBranch(branch?: string, cwd?: string): Promise<boolean>;
  createFeatureBranch(
    taskKey: string,
    baseBranch?: string,
    options?: { cwd?: string; startFromRemote?: boolean },
  ): Promise<{ success: boolean; branchName: string; message: string }>;
  continueFeatureBranch(
    branch: string,
    options?: { cwd?: string; ownedWorktreeRoot?: string },
  ): Promise<{ success: boolean; branchName: string; message: string }>;
  collectLandedWork(
    branch: string,
    baseBranch: string,
    options?: { cwd?: string; basePreference?: "remote-first" | "local-first" },
  ): Promise<string | undefined>;
  hasCommitsAhead(
    branch: string,
    baseBranch: string,
    options?: { cwd?: string; basePreference?: "remote-first" | "local-first" },
  ): Promise<boolean>;
  removeReviewWorktree(
    worktreePath: string,
    options?: { verbose?: boolean; cwd?: string },
  ): Promise<{ success: boolean; error?: string }>;
  prepareReviewWorktree(
    branch: string,
    options?: { verbose?: boolean; cwd?: string; installDependencies?: boolean },
  ): Promise<{ success: boolean; path?: string; error?: string; inUse?: boolean }>;
  getReviewWorktreePath(branch?: string, gitCommonDir?: string): string;
  cleanupStaleReviewWorktrees(
    keepPath: string,
    options?: { verbose?: boolean; cwd?: string; idleCap?: number; now?: number },
  ): Promise<void>;
  releaseReviewWorktree(worktreePath: string): void;
  isolateWorktreeHooks(worktreePath: string, options?: { verbose?: boolean }): Promise<void>;
  enableWorktreeConfig(cwd: string): Promise<{ success: boolean; output: string; error?: string }>;
  prepareWorktreeForAgent(
    worktreePath: string,
    options?: { verbose?: boolean },
  ): Promise<{ success: boolean; packageManager?: string; error?: string }>;
  installDependencies(
    workingDir: string,
    options?: { verbose?: boolean },
  ): Promise<{ success: boolean; packageManager?: string; error?: string }>;
  fetchWithRetry: typeof sharedFetchWithRetry;
}
