/**
 * Holds a PR's CI repair while its base branch fails the same check for the
 * same reason: GitHub Actions tests the PR merged with its base, so every open
 * PR inherits the base's failure, and only a fix on the base ends it.
 *
 * For each failing check the base branch's tip is asked the same question:
 * - same failure: no repair, no attempt spent, no comment;
 * - passing, or failing for another reason: a held PR gets its base merged in
 *   (a re-run would reuse the old merge commit), any other PR is repaired;
 * - still running: wait for it, at most {@link BASE_RESULT_WAIT_MS} unless the
 *   PR is already held;
 * - anything unreadable or uncertain: repair, so a missing permission or an
 *   unknown log format never disables repairs.
 *
 * The hold is stored with the PR's CI state and survives a restart. After
 * {@link BASE_HOLD_LIMIT_MS} the PR goes to a person.
 */
import type { BaseBranchCi, CiFailure, CiJobLog, CiProvider } from "../code-host/ci-provider";
import type { CiBaseHoldState, CiFixState } from "../state/ci-fix-state";
import type { WorkerState } from "../state/worker-state";
import { postBaseFailureEscalation } from "./ci-escalation";
import { compareFailureCauses } from "./ci-failure-cause";
import type { CauseComparison } from "./ci-failure-cause";

/** Longest hold on a base branch that keeps failing before a person is asked. */
export const BASE_HOLD_LIMIT_MS = 6 * 60 * 60_000;
/** Longest wait for a base branch check that has no result yet. */
export const BASE_RESULT_WAIT_MS = 15 * 60_000;
/** Longest wait for the requested base merge before the PR is repaired after all. */
export const BASE_MERGE_WAIT_MS = 30 * 60_000;

/** `pending`: still running on the base tip. `absent`: it has no result there. */
type BaseVerdict = CauseComparison | "pending" | "absent";

interface HoldSubject {
  repo: string;
  prNumber: number;
  headSha: string;
  /** Base branch, when this poll's PR response carried it (a 304 does not). */
  baseRef?: string;
  /** The failures a repair would be started for. */
  failures: CiFailure[];
}

interface CiBaseHoldOptions {
  /** Watcher name used as the log prefix. */
  label: string;
  provider: Pick<CiProvider, "baseBranch" | "fetchChange" | "postComment">;
  workerState: Pick<WorkerState, "setCiFixState">;
  describe: (repo: string, prNumber: number) => string;
  now: () => number;
  /** Whether the worker may merge the base into a PR; absent means it cannot. */
  canMergeBase?: () => boolean;
}

/** What the base branch says about each failing check, sorted by consequence. */
interface Findings {
  /** The PR has a failure the base does not explain. */
  own: boolean;
  /** Checks that fail on the base for the same reason. */
  same: string[];
  pending: boolean;
  /** A held check has no result on the new base tip (yet). */
  absent: boolean;
}

const prKey = (repo: string, prNumber: number) => `${repo.toLowerCase()}#${prNumber}`;
const runKey = (runId: number, attempt = 1) => `${runId}:${attempt}`;

/**
 * Whether the CI watcher wants the base merged into this PR head because the
 * base branch stopped failing. Read by the base-sync scheduler.
 */
export function isBaseMergeRequested(
  workerState: Pick<WorkerState, "getCiFixState">,
  repo: string,
  prNumber: number,
  headSha: string,
  now = Date.now(),
): boolean {
  try {
    const hold = workerState.getCiFixState(repo, prNumber).baseHold;
    return (
      hold?.headSha === headSha &&
      hold.mergeRequestedAt !== undefined &&
      now - hold.mergeRequestedAt < BASE_MERGE_WAIT_MS
    );
  } catch {
    // The CI watcher reports the malformed row; base sync goes on without it.
    return false;
  }
}

export class CiBaseHold {
  /** Base branch per PR, for polls whose PR response is a 304. */
  private readonly baseRefs = new Map<string, string>();
  /** Base CI and logs read this tick, so PRs on one base share the requests. */
  private readonly baseCi = new Map<string, Promise<BaseBranchCi | null>>();
  private readonly baseLogs = new Map<string, Promise<CiJobLog[] | null>>();
  /** Log comparisons per PR; results of finished runs do not change. */
  private readonly comparisons = new Map<string, Map<string, CauseComparison>>();

  constructor(private readonly options: CiBaseHoldOptions) {}

  /** Read the base branches again on this polling cycle. */
  beginTick(): void {
    this.baseCi.clear();
    this.baseLogs.clear();
  }

  /** Forget changes that are no longer watched. */
  retain(watchedKeys: ReadonlySet<string>): void {
    for (const cache of [this.baseRefs, this.comparisons]) {
      for (const key of cache.keys()) if (!watchedKeys.has(key)) cache.delete(key);
    }
  }

  /**
   * Whether the repair must not start now because of the base branch. Updates
   * and saves `state`; at the end of a hold it posts the one comment that
   * hands the PR to a person.
   */
  async holds(subject: HoldSubject, state: CiFixState): Promise<boolean> {
    if (!this.options.provider.baseBranch) return false;
    const hold = this.currentHold(subject, state);
    if (hold.mergeRequestedAt !== undefined) {
      if (this.options.now() - hold.mergeRequestedAt < BASE_MERGE_WAIT_MS) return true;
      this.log(subject, "↪️ ", "the base branch was not merged in time; repairing the PR instead");
      return this.release(subject, state);
    }
    let base: BaseBranchCi | null;
    let baseRef: string | undefined;
    let findings: Findings;
    try {
      baseRef = await this.baseRef(subject);
      base = baseRef ? await this.readBaseCi(subject.repo, baseRef) : null;
      if (!baseRef || !base) return this.release(subject, state);
      findings = await this.examine(subject, base, hold);
    } catch (error) {
      if (state.baseHold) {
        this.log(
          subject,
          "↪️ ",
          `could not read the base branch's CI: ${(error as Error).message}`,
        );
      }
      return this.release(subject, state);
    }
    if (findings.own) return this.release(subject, state);
    if (findings.same.length > 0) {
      return this.holdOnFailure(subject, state, hold, { ref: baseRef, sha: base.sha }, findings);
    }
    if (findings.pending || findings.absent) {
      return this.awaitBaseResult(subject, state, hold, baseRef, findings);
    }
    return this.requestBaseMerge(subject, state, hold, { ref: baseRef, sha: base.sha });
  }

  /** The stored hold; a moved head keeps only how long the base has been failing. */
  private currentHold({ headSha }: HoldSubject, { baseHold }: CiFixState): CiBaseHoldState {
    if (baseHold?.headSha === headSha) return baseHold;
    return { headSha, checks: [], since: baseHold?.since, baseSha: baseHold?.baseSha };
  }

  private async examine(
    subject: HoldSubject,
    base: BaseBranchCi,
    hold: CiBaseHoldState,
  ): Promise<Findings> {
    const findings: Findings = { own: false, same: [], pending: false, absent: false };
    for (const failure of subject.failures) {
      const verdict = await this.compare(subject, failure, base);
      const held = hold.checks.includes(failure.name);
      if (verdict === "same") findings.same.push(failure.name);
      else if (verdict === "pending") findings.pending = true;
      else if (verdict === "absent" && held) findings.absent = true;
      else if (verdict !== "different" || !held) findings.own = true;
    }
    return findings;
  }

  private async compare(
    { repo, prNumber }: HoldSubject,
    failure: CiFailure,
    base: BaseBranchCi,
  ): Promise<BaseVerdict> {
    const { baseBranch } = this.options.provider;
    // A commit status has no log to compare.
    if (!baseBranch || failure.workflowRunId === undefined) return "unsure";
    const check = base.checks.find((candidate) => candidate.name === failure.name);
    if (!check) return "absent";
    if (check.state === "pending") return "pending";
    if (check.state === "success") return "different";

    const ours = runKey(failure.workflowRunId, failure.runAttempt);
    const theirs = runKey(check.workflowRunId, check.runAttempt);
    const key = prKey(repo, prNumber);
    const known = this.comparisons.get(key) ?? new Map<string, CauseComparison>();
    const cached = known.get(`${ours}/${theirs}`);
    if (cached) return cached;
    const baseLogs = await this.readBaseLogs(repo, check.workflowRunId, theirs);
    const prLogs = baseLogs && (await baseBranch.fetchFailedJobLogs(repo, failure.workflowRunId));
    if (!baseLogs || !prLogs) return "unsure";
    const result = compareFailureCauses(prLogs, baseLogs);
    this.comparisons.set(key, known.set(`${ours}/${theirs}`, result));
    return result;
  }

  private async holdOnFailure(
    subject: HoldSubject,
    state: CiFixState,
    hold: CiBaseHoldState,
    base: { ref: string; sha: string },
    { same }: Findings,
  ): Promise<boolean> {
    const since = hold.since ?? this.options.now();
    if (this.expired(since)) return this.escalate(subject, state, base.ref, base.sha);
    const news = hold.baseSha !== base.sha || same.some((name) => !hold.checks.includes(name));
    if (!news && hold.waitingSince === undefined) return true;
    const checks = [...new Set([...hold.checks, ...same])];
    this.save(subject, state, { headSha: subject.headSha, checks, since, baseSha: base.sha });
    if (news) {
      this.log(
        subject,
        "⏸️ ",
        `${same.join(", ")} also fails on the base branch ${base.ref} @ ${base.sha.slice(0, 7)} ` +
          "for the same reason; not repairing it here, waiting for the base to be fixed",
      );
    }
    return true;
  }

  /**
   * The base tip has no result yet. A held PR waits for a running check within
   * its hold; everything else waits {@link BASE_RESULT_WAIT_MS} once per head.
   */
  private async awaitBaseResult(
    subject: HoldSubject,
    state: CiFixState,
    hold: CiBaseHoldState,
    baseRef: string,
    { pending }: Findings,
  ): Promise<boolean> {
    const now = this.options.now();
    const held = hold.checks.length > 0;
    if (held && pending) {
      if (hold.since === undefined || !this.expired(hold.since)) return true;
      return this.escalate(subject, state, baseRef, hold.baseSha);
    }
    if (hold.waitingSince === undefined) {
      this.save(subject, state, { ...hold, waitingSince: now });
      if (!held) {
        this.log(
          subject,
          "⏳",
          `the base branch ${baseRef} is still running the failed check(s); waiting up to ` +
            `${BASE_RESULT_WAIT_MS / 60_000} minutes for its result before repairing`,
        );
      }
      return true;
    }
    if (now - hold.waitingSince < BASE_RESULT_WAIT_MS) return true;
    // An unheld PR keeps the record, so the same head never waits again.
    return held ? this.release(subject, state) : false;
  }

  /** The held failure is gone from the base: the PR needs a run against the new base. */
  private requestBaseMerge(
    subject: HoldSubject,
    state: CiFixState,
    hold: CiBaseHoldState,
    base: { ref: string; sha: string },
  ): boolean {
    if (!this.options.canMergeBase?.()) return this.release(subject, state);
    this.save(subject, state, { ...hold, mergeRequestedAt: this.options.now() });
    this.log(
      subject,
      "🔄",
      `the base branch ${base.ref} @ ${base.sha.slice(0, 7)} no longer has this failure; ` +
        "merging it into the PR for a new CI result",
    );
    return true;
  }

  private async escalate(
    subject: HoldSubject,
    state: CiFixState,
    baseRef: string,
    baseSha: string | undefined,
  ): Promise<boolean> {
    const { repo, prNumber, headSha, failures } = subject;
    state.escalatedSha = headSha;
    this.save(subject, state, undefined);
    await postBaseFailureEscalation({
      source: this.options.label,
      change: this.options.describe(repo, prNumber),
      failureNames: failures.map((failure) => failure.name),
      baseRef,
      baseSha,
      heldHours: BASE_HOLD_LIMIT_MS / 3_600_000,
      postComment: (body) => this.options.provider.postComment(repo, prNumber, body),
    });
    return true;
  }

  /** Forget the hold and let the repair run. */
  private release(subject: HoldSubject, state: CiFixState): false {
    if (state.baseHold) this.save(subject, state, undefined);
    return false;
  }

  private save(
    { repo, prNumber }: HoldSubject,
    state: CiFixState,
    hold: CiBaseHoldState | undefined,
  ): void {
    state.baseHold = hold;
    this.options.workerState.setCiFixState(repo, prNumber, state);
  }

  private expired(since: number): boolean {
    return this.options.now() - since >= BASE_HOLD_LIMIT_MS;
  }

  private async baseRef(subject: HoldSubject): Promise<string | undefined> {
    const { repo, prNumber } = subject;
    const key = prKey(repo, prNumber);
    const ref =
      subject.baseRef ??
      this.baseRefs.get(key) ??
      (await this.options.provider.fetchChange(repo, prNumber)).data?.baseRef;
    if (ref) this.baseRefs.set(key, ref);
    return ref;
  }

  private readBaseCi(repo: string, branch: string): Promise<BaseBranchCi | null> {
    const key = `${repo.toLowerCase()}#${branch}`;
    const read =
      this.baseCi.get(key) ??
      this.options.provider.baseBranch?.fetchCi(repo, branch) ??
      Promise.resolve(null);
    this.baseCi.set(key, read);
    return read;
  }

  private readBaseLogs(repo: string, runId: number, run: string): Promise<CiJobLog[] | null> {
    const key = `${repo.toLowerCase()}#${run}`;
    const read =
      this.baseLogs.get(key) ??
      this.options.provider.baseBranch?.fetchFailedJobLogs(repo, runId) ??
      Promise.resolve(null);
    this.baseLogs.set(key, read);
    return read;
  }

  private log({ repo, prNumber }: HoldSubject, icon: string, message: string): void {
    console.log(
      `${icon} [${this.options.label}] ${this.options.describe(repo, prNumber)}: ${message}`,
    );
  }
}
