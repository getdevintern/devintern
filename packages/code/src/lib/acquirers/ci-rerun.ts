/**
 * The single re-run of failed CI jobs after a repair that made no change.
 * Optional: it needs a provider that can re-run jobs and a credential allowed
 * to. The watcher hands the PR to a person whenever it is not possible.
 */
import { classifyGitHubAuthError } from "../code-host/github/github-errors";
import type { CiFailure, CiProvider } from "../code-host/ci-provider";
import type { CiFixState } from "../state/ci-fix-state";

/** Whether this failure is the result of the re-run the watcher requested on `headSha`. */
export function failedOnRerun(failure: CiFailure, headSha: string, state: CiFixState): boolean {
  return state.rerunSha === headSha && (failure.runAttempt ?? 1) > 1;
}

export class CiRerun {
  /** Repos whose credential refused a re-run; the reason is logged once each. */
  private refusedRepos = new Set<string>();

  constructor(
    private readonly label: string,
    private readonly provider: Pick<CiProvider, "rerunFailedJobs">,
  ) {}

  /**
   * Whether one re-run of this head could turn every given failure green: none
   * was requested for it yet, and each failure is a workflow run.
   */
  isPossible(failures: CiFailure[], headSha: string, state: CiFixState): boolean {
    return (
      this.provider.rerunFailedJobs !== undefined &&
      state.rerunSha !== headSha &&
      failures.length > 0 &&
      failures.every((failure) => failure.workflowRunId !== undefined)
    );
  }

  /**
   * Request the re-run. Never throws.
   *
   * @param change - Display reference of the PR/MR, for log lines
   * @returns False when any request was refused or failed
   */
  async request(repo: string, change: string, failures: CiFailure[]): Promise<boolean> {
    try {
      for (const { workflowRunId } of failures) {
        if (workflowRunId !== undefined) {
          await this.provider.rerunFailedJobs?.(repo, workflowRunId);
        }
      }
    } catch (error) {
      this.logRefusal(repo, change, error);
      return false;
    }
    console.log(
      `🔁 [${this.label}] ${change}: the agent made no change; re-running the failed job(s) once: ` +
        failures.map((failure) => failure.name).join(", "),
    );
    return true;
  }

  private logRefusal(repo: string, change: string, error: unknown): void {
    if (classifyGitHubAuthError(error) !== "missing-permission") {
      console.warn(
        `⚠️  [${this.label}] ${change}: could not re-run the failed job(s): ${(error as Error).message}`,
      );
      return;
    }
    const key = repo.toLowerCase();
    if (this.refusedRepos.has(key)) return;
    this.refusedRepos.add(key);
    console.log(
      `ℹ️  [${this.label}] ${repo}: the GitHub credential cannot re-run failed jobs ` +
        "(optional permission Actions: Write); handing such PRs to a person instead",
    );
  }
}
