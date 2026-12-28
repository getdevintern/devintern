/**
 * Merge states of blocker PRs as the code host reported them, for one tracker
 * dependency gate.
 *
 * The gate asks about the PRs an unmet decision names, at most once per
 * cooldown and PR, and remembers each final answer, so a merge counts even
 * when the PR registry's row is stale or missing.
 */

import type {
  DependencyFacts,
  DependencyGateDecision,
  MergeStateAnswer,
} from "../dependencies/gate";
import { observedPr, prLookupKey } from "../dependencies/observed-pr-state";
import type { UnknownMergeStateLookup } from "./injected-acquirer";
import { MERGE_STATE_LOOKUP_COOLDOWN_MS, MERGE_STATE_LOOKUP_TIMEOUT_MS } from "./injected-acquirer";

/** A decision that holds the ticket back. */
type UnmetDecision = Exclude<DependencyGateDecision, { kind: "ready" }>;

export interface TrackerMergeStatesOptions {
  /** Ask the code host about one PR; without it nothing is looked up. */
  resolve?: (lookup: UnknownMergeStateLookup) => Promise<MergeStateAnswer | null>;
  /** Per-lookup timeout (defaults to {@link MERGE_STATE_LOOKUP_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Log prefix (`[fleet:platform]`). */
  scope: string;
  now: () => number;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Whether a remembered answer may replace the registry's view. The registry
 * wins once it has a settled row; a re-run supersedes a `closed` answer (the
 * PR may be reopened).
 */
function answerApplies(facts: DependencyFacts, answer: MergeStateAnswer): boolean {
  if (facts.pr && facts.pr.state !== "open" && facts.pr.state !== "closed-unknown") return false;
  return !(answer.state === "closed" && facts.latestRun?.status === "in_progress");
}

/** Looks up blocker PRs and overlays the answers on the local facts. */
export class TrackerMergeStates {
  private readonly lastLookup = new Map<string, number>();
  /** Final PR states the code host reported, per {@link prLookupKey}. */
  private readonly observed = new Map<string, MergeStateAnswer>();

  constructor(private readonly options: TrackerMergeStatesOptions) {}

  /**
   * Apply remembered answers to a blocker and its stack bases. Unlike the
   * ad-hoc gate's `overlayObservedPrState`, a `closed` answer also replaces an
   * `open` registry row, and the PR's repo is the one its latest run worked in.
   */
  overlay(facts: DependencyFacts, fallbackRepo: string): DependencyFacts {
    const repo = facts.latestRun?.repo ?? fallbackRepo;
    const withBase = facts.stackBase
      ? { ...facts, stackBase: this.overlay(facts.stackBase, repo) }
      : facts;
    const number = withBase.pr?.number ?? withBase.latestRun?.prNumber;
    if (number === undefined) return withBase;
    const answer = this.observed.get(prLookupKey(repo, number));
    if (!answer || !answerApplies(withBase, answer)) return withBase;
    return { ...withBase, pr: observedPr(withBase, number, answer) };
  }

  /** Ask the code host about the PRs an unmet decision names; true when any answered. */
  async lookUp(
    decision: UnmetDecision,
    facts: readonly DependencyFacts[],
    repo: string,
  ): Promise<boolean> {
    const answers = await Promise.all(
      decision.mergeStateLookups.map(({ key, pr }) => {
        const prRepo = facts.find((entry) => entry.key === key)?.latestRun?.repo ?? repo;
        return this.lookUpOne({ repo: prRepo, taskKey: key, pr });
      }),
    );
    return answers.some(Boolean);
  }

  private async lookUpOne(lookup: UnknownMergeStateLookup): Promise<boolean> {
    const { resolve, timeoutMs, scope, now } = this.options;
    if (!resolve) return false;
    const lookupKey = prLookupKey(lookup.repo, lookup.pr.number);
    const last = this.lastLookup.get(lookupKey);
    if (last !== undefined && now() - last < MERGE_STATE_LOOKUP_COOLDOWN_MS) return false;
    this.lastLookup.set(lookupKey, now());
    try {
      const answer = await withTimeout(resolve(lookup), timeoutMs ?? MERGE_STATE_LOOKUP_TIMEOUT_MS);
      if (!answer) return false;
      this.observed.set(lookupKey, answer);
      return true;
    } catch (error) {
      console.warn(
        `⚠️  ${scope} could not check whether ${lookup.taskKey} PR #${lookup.pr.number} merged: ` +
          `${(error as Error).message}`,
      );
      return false;
    }
  }
}
