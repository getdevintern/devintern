/** The CI watcher's persisted retry budget per PR: when it starts over. */
import type { CiFixState } from "../state/ci-fix-state";
import type { WorkerState } from "../state/worker-state";
import { RowParseError } from "../state/row-parse";

export class CiRetryBudget {
  /**
   * @param label - Watcher name used as the log prefix
   * @param describe - Display reference of a PR/MR, for log lines
   */
  constructor(
    private readonly label: string,
    private readonly workerState: Pick<WorkerState, "getCiFixState" | "setCiFixState">,
    private readonly describe: (repo: string, prNumber: number) => string,
  ) {}

  /**
   * Start over when the head moved past the commit that was handed to a person
   * or re-run. A repair that pushes clears `rerunSha` itself, so the agent's
   * own commits never renew the budget here.
   */
  renewIfHeadMoved(repo: string, prNumber: number, headSha: string, state: CiFixState): void {
    const escalated = state.escalatedSha !== undefined && state.escalatedSha !== headSha;
    const rerun = state.rerunSha !== undefined && state.rerunSha !== headSha;
    if (!escalated && !rerun) return;
    if (escalated) {
      console.log(
        `♻️  [${this.label}] ${this.describe(repo, prNumber)}: head moved past escalation point; retrying CI fixes`,
      );
    }
    state.consecutiveFailures = 0;
    state.escalatedSha = undefined;
    state.rerunSha = undefined;
    state.rerunAccepted = undefined;
    this.workerState.setCiFixState(repo, prNumber, state);
  }

  /**
   * Zero the attempt counter because CI went green. The re-run marker stays:
   * a head commit is re-run at most once, even when it fails again later.
   */
  resetOnGreen(repo: string, prNumber: number): void {
    let state: CiFixState;
    try {
      state = this.workerState.getCiFixState(repo, prNumber);
    } catch (error) {
      if (!(error instanceof RowParseError)) throw error;
      // A fully green result is an explicit reset point, even if the previous
      // retry count was corrupt. Failed CI must never take this path.
      console.warn(
        `⚠️  [${this.label}] ${this.describe(repo, prNumber)}: repairing malformed CI retry state after CI passed: ${error.message}`,
      );
      this.workerState.setCiFixState(repo, prNumber, { consecutiveFailures: 0 });
      return;
    }
    const spent = state.consecutiveFailures > 0 || state.escalatedSha !== undefined;
    if (spent) {
      console.log(
        `💚 [${this.label}] ${this.describe(repo, prNumber)}: CI passed; resetting CI fix counter`,
      );
    }
    if (spent || state.baseHold) {
      this.workerState.setCiFixState(repo, prNumber, {
        ...state,
        consecutiveFailures: 0,
        escalatedSha: undefined,
        baseHold: undefined,
      });
    }
  }
}
