/**
 * Dedupe claims for error-monitor issues.
 *
 * An issue is claimed once under its own id when first seen, and once more per
 * regression (resolved, then unresolved again by a new event) under
 * `<externalId>@regressed:<epoch ms>`. A still-open issue therefore never
 * re-runs, and a regressed one re-runs once per regression.
 */

import type { WebhookQueue } from "../state/webhook-queue";
import { SourceFetchError } from "./source-fetch";
import type { ErrorMonitorIssue, ErrorMonitorProvider } from "./error-monitor";

export interface ErrorMonitorClaim {
  /** `processed_events` id held by this dispatch. */
  key: string;
  /** Epoch ms of the regression being handled; unset on the first dispatch. */
  regressedAt?: number;
}

/** How the pickup log line describes a claim. */
export function pickupLabel(claim: ErrorMonitorClaim): string {
  return claim.regressedAt === undefined ? "picked up" : "regressed, picked up again";
}

type ClaimQueue = Pick<WebhookQueue, "tryMarkProcessed" | "latestProcessedAt">;

export interface IssueClaimerOptions<TIssue extends ErrorMonitorIssue> {
  name: string;
  queue: ClaimQueue;
  provider: ErrorMonitorProvider<TIssue>;
  /**
   * URL of an earlier fix PR for this issue that is still open, or null when
   * there is none. Throws when that cannot be determined.
   */
  findOpenFixPr?: (issue: TIssue) => Promise<string | null>;
}

export class IssueClaimer<TIssue extends ErrorMonitorIssue> {
  /** Last logged lookup failure per issue, so an outage does not warn every tick. */
  private readonly loggedFailures = new Map<string, string>();

  constructor(private readonly options: IssueClaimerOptions<TIssue>) {}

  /** The provider refused a regression read this tick; first-time claims still work. */
  private regressionReadsDenied = false;

  /** Call once per poll, before its first {@link claim}. */
  startTick(): void {
    this.regressionReadsDenied = false;
  }

  /**
   * Atomically claim the issue for a run, or return null when it must not run now.
   *
   * @throws {SourceFetchError} `rate-limited`, so the caller stops polling and
   *   honors the provider's retry window.
   */
  async claim(issue: TIssue): Promise<ErrorMonitorClaim | null> {
    const { name, queue, provider } = this.options;
    if (queue.tryMarkProcessed(name, issue.externalId)) return { key: issue.externalId };
    if (!provider.regressedAt || this.regressionReadsDenied) return null;

    const regressedAt = await this.lookup(issue, "check for a regression", async () => {
      try {
        return await provider.regressedAt!(issue);
      } catch (error) {
        if (error instanceof SourceFetchError && error.status === "auth-failed") {
          this.regressionReadsDenied = true;
        }
        throw error;
      }
    });
    if (regressedAt === undefined || regressedAt === null) return null;
    const handledAt = queue.latestProcessedAt(name, issue.externalId, "@regressed:");
    if (handledAt !== null && regressedAt <= handledAt) return null;

    // Resolved before claiming: a failed lookup must leave the regression
    // unclaimed so a later tick decides.
    const { findOpenFixPr } = this.options;
    let openPr: string | null = null;
    if (findOpenFixPr) {
      const found = await this.lookup(issue, "check the previous fix PR", () =>
        findOpenFixPr(issue),
      );
      if (found === undefined) return null;
      openPr = found;
    }

    const key = `${issue.externalId}@regressed:${regressedAt}`;
    if (!queue.tryMarkProcessed(name, key)) return null;
    if (openPr) {
      // The claim is kept: the open PR is the answer to this regression, so
      // merging it later must not start another run.
      console.log(
        `⏭️  [${name}] ${issue.displayId} regressed, but its fix PR is still open: ${openPr}`,
      );
      return null;
    }
    return { key, regressedAt };
  }

  /** Run a lookup; `undefined` means it failed (logged once per distinct message). */
  private async lookup<T>(
    issue: TIssue,
    action: string,
    run: () => Promise<T>,
  ): Promise<T | undefined> {
    const failureKey = `${action}:${issue.externalId}`;
    try {
      const value = await run();
      this.loggedFailures.delete(failureKey);
      return value;
    } catch (error) {
      if (error instanceof SourceFetchError && error.status === "rate-limited") throw error;
      const message = (error as Error).message;
      if (this.loggedFailures.get(failureKey) !== message) {
        this.loggedFailures.set(failureKey, message);
        console.warn(
          `⚠️  [${this.options.name}] could not ${action} for ${issue.displayId}: ${message}. ` +
            "It will be checked again on a later poll.",
        );
      }
      return undefined;
    }
  }
}
