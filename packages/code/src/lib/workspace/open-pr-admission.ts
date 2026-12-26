/**
 * How one fleet task run passes `max_open_prs` (see `worker/open-pr-limit.ts`):
 * asked before the dependency gate, asked again and reserved in one step right
 * before the supervisor gets the job, released when the run settles.
 *
 * The room is not reserved during the dependency gate: a ticket its blockers
 * hold back would otherwise take the last slot on every poll.
 */

import { CREATE_PR_PATTERN } from "../automation/config";
import { getOpenPrLimiter } from "../worker/open-pr-limit";
import type { OpenPrWork } from "../worker/open-pr-limit";
import type { TeamConfig, WorkspaceConfig } from "./config-types";

/** One run's admission; safe to {@link settle} at any point. */
export class OpenPrAdmission {
  private release: (() => void) | undefined;
  private held = false;

  /**
   * @param run.hold - Whether the limit holds this run; otherwise it only counts
   * @param run.listed - Show the run as a held tracker ticket
   */
  constructor(
    private readonly run: {
      taskKey: string;
      hold: boolean;
      listed: boolean;
      team?: string;
      tracker?: string;
      source: string;
    },
  ) {}

  /** Whether the run must wait. A run that opens no PR never does. */
  isHeld(repo: string, args: readonly string[]): boolean {
    const { hold, listed, taskKey, team, tracker, source } = this.run;
    const limiter = getOpenPrLimiter();
    if (!limiter || !hold) return false;
    const reason = opensPr(args) ? limiter.holdReason(repo, this.work()) : null;
    this.held = reason !== null;
    if (reason !== null && listed) {
      limiter.holdTicket({ taskKey, team, tracker, source, repo }, reason);
    }
    return this.held;
  }

  /** Take the room the run needs; `false` when it is gone. Synchronous on purpose. */
  reserve(repo: string, args: readonly string[]): boolean {
    if (this.isHeld(repo, args)) return false;
    if (opensPr(args)) this.release = getOpenPrLimiter()?.reserve(repo, this.work());
    this.unlist();
    return true;
  }

  /** The run ended, or never started. */
  settle(): void {
    this.release?.();
    this.release = undefined;
    if (!this.held) this.unlist();
  }

  private unlist(): void {
    // Also for a run a person started: it takes the held ticket over.
    getOpenPrLimiter()?.clearTicket(this.run.team, this.run.taskKey);
  }

  private work(): OpenPrWork {
    return { kind: "task", taskKey: this.run.taskKey };
  }
}

/** The admission of one fleet executor run, from the executor's options. */
export function openPrAdmission(run: {
  taskKey: string;
  options: { holdAtOpenPrLimit?: boolean; runOrigin?: string };
  team: TeamConfig | undefined;
  config: WorkspaceConfig;
  source: string;
}): OpenPrAdmission {
  const { taskKey, options, team, config, source } = run;
  const hold = options.holdAtOpenPrLimit === true;
  return new OpenPrAdmission({
    taskKey,
    hold,
    listed: hold && options.runOrigin !== "error_monitor",
    team: team?.name,
    tracker: team?.tracker ?? config.defaults.tracker,
    source,
  });
}

/** Whether a run with these CLI args opens a pull request. */
export function opensPr(args: readonly string[]): boolean {
  return args.some((arg) => CREATE_PR_PATTERN.test(arg));
}
