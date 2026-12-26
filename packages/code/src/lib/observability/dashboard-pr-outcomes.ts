/**
 * How agent PRs turned out, by the harness and model that implemented them, for
 * `GET /api/stats`. Covers the PRs opened in the window and reads only local
 * records: PR sizes were stored when the PR was opened or merged.
 */

import type { AgentStreamUsage } from "@devintern/agent-harness";

import type { AgentPrStatsRow } from "../state/agent-pr-stats";
import type { PrWork, PrWorkCall, PrWorkRun, RunPrWorkReader } from "../state/run-pr-work";
import { FOLLOW_UP_ORIGINS } from "../state/run-lineage";
import type { RunStatsWeek } from "../state/run-stats";
import { median, weekStartIso } from "../state/run-stats-math";

/** Changed lines (added plus removed) of a PR; `unknown` when no size was recorded. */
export const PR_SIZES = ["up-to-150", "151-400", "401-900", "over-900", "unknown"] as const;
export type PrSize = (typeof PR_SIZES)[number];

/** Outcomes of a set of PRs. Every rate carries the number of PRs it covers. */
export interface PrOutcomeCounts {
  /** PRs opened: the sum of the next four, and the basis of the two shares. */
  prs: number;
  merged: number;
  /** Closed without merging. */
  closed: number;
  open: number;
  /** Closed, but nothing recorded whether they merged. */
  unknownOutcome: number;
  /** PRs that needed at least one CI-fix run. */
  ciFixPrs: number;
  /** PRs with at least one run for review or mention feedback. */
  feedbackPrs: number;
  /** Verification rounds over the task's own runs on a PR, for the PRs with any. */
  verify: { prs: number; rounds: number };
  /** Run start to merge, over the `prs` merged PRs where both are known. */
  timeToMerge: { prs: number; medianMs: number | null };
}

/** Outcomes of a set of PRs, and of those of each size. */
export interface SizedPrOutcomes extends PrOutcomeCounts {
  /** Sizes that occur, smallest first, unknown last. */
  bySize: ({ size: PrSize } & PrOutcomeCounts)[];
}

/** PRs implemented by one harness and model. */
export interface PrOutcomeGroup extends SizedPrOutcomes {
  /** `unknown` when no run could be tied to the PR. */
  harness: string;
  /** Absent when unknown; such PRs are never counted for a model. */
  model?: string;
  /** PRs opened per week, without empty weeks. */
  perWeek: RunStatsWeek[];
}

/**
 * Tokens one harness spent per merged PR, over every run that names the PR and
 * the deferred runs that led to them. Harnesses count cached input differently,
 * so there is no total over them.
 */
export interface HarnessMergedPrTokens {
  harness: string;
  /** Merged PRs this harness worked on. */
  mergedPrs: number;
  /** Of those, the PRs where every call reported its tokens; `average` covers only these. */
  prsWithTokens: number;
  /** Mean per PR. Absent without such PRs; so is a count not every call reported. */
  average?: AgentStreamUsage;
}

/** `stats.prOutcomes` of `GET /api/stats`. */
export interface PrOutcomes {
  /** Agent PRs opened in the window. */
  prs: number;
  /** Most PRs first. */
  groups: PrOutcomeGroup[];
  tokensPerMergedPr: HarnessMergedPrTokens[];
}

/** A PR with the runs that worked on it. */
export interface PrFacts {
  pr: AgentPrStatsRow;
  /** The run that implemented the PR; absent when unknown. */
  implementation?: PrWorkRun;
  /** Every run of the task itself that worked on the PR, deferred ones included. */
  taskRuns: PrWorkRun[];
  followUps: PrWorkRun[];
  harness: string;
  model?: string;
}

const TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;

/** Items by key, in order of first appearance. */
export function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function isFollowUp(run: PrWorkRun): boolean {
  return (FOLLOW_UP_ORIGINS as readonly string[]).includes(run.origin);
}

function refKey(repo: string, prNumber: number): string {
  return `${repo.toLowerCase()}#${prNumber}`;
}

/** Runs by the PR they name: by URL, else by repository and number. */
function runsByPr(
  prs: readonly AgentPrStatsRow[],
  runs: readonly PrWorkRun[],
): Map<AgentPrStatsRow, PrWorkRun[]> {
  const byUrl = new Map(prs.flatMap((pr) => (pr.webUrl ? [[pr.webUrl, pr] as const] : [])));
  const byRef = new Map(prs.map((pr) => [refKey(pr.repo, pr.prNumber), pr]));
  const result = new Map<AgentPrStatsRow, PrWorkRun[]>(prs.map((pr) => [pr, []]));
  for (const run of runs) {
    const pr =
      (run.prUrl ? byUrl.get(run.prUrl) : undefined) ??
      (run.repo && run.prNumber !== undefined
        ? byRef.get(refKey(run.repo, run.prNumber))
        : undefined);
    if (pr) result.get(pr)?.push(run);
  }
  return result;
}

/**
 * The run that opened the PR: the first one that names it and is not a
 * follow-up. A PR the agent opened itself in a failed run is registered
 * without the run naming it, so its task and branch identify the run.
 */
function openingRun(
  pr: AgentPrStatsRow,
  linked: readonly PrWorkRun[],
  taskRuns: readonly PrWorkRun[],
): PrWorkRun | undefined {
  return (
    linked.find((run) => !isFollowUp(run)) ??
    taskRuns
      .filter(
        (run) =>
          !run.prUrl &&
          run.prNumber === undefined &&
          run.branch !== undefined &&
          run.branch === pr.branch &&
          run.startedAt <= pr.openedAt,
      )
      .at(-1)
  );
}

export function implementCall(work: PrWork | undefined): PrWorkCall | undefined {
  // The last one left the code that was delivered.
  return work?.calls.filter((call) => call.step === "implement").at(-1);
}

/**
 * A run and the deferred runs of the same task right before it, oldest first:
 * a run after a usage limit continues their work. Stops at a deferred run that
 * already names another PR.
 */
function withDeferredRuns(
  run: PrWorkRun,
  linked: readonly PrWorkRun[],
  taskRuns: readonly PrWorkRun[],
): PrWorkRun[] {
  const chain = [run];
  for (let index = taskRuns.indexOf(run) - 1; index >= 0; index -= 1) {
    const earlier = taskRuns[index];
    if ((earlier.repo && earlier.repo !== run.repo) || earlier.team !== run.team) continue;
    const namesPr = earlier.prUrl !== undefined || earlier.prNumber !== undefined;
    if (earlier.status !== "deferred" || (namesPr && !linked.includes(earlier))) break;
    chain.unshift(earlier);
  }
  return chain;
}

/** Tie each PR to the runs that worked on it, with what their agents did. */
export function collectFacts(
  prs: readonly AgentPrStatsRow[],
  reader: Pick<RunPrWorkReader, "runs" | "work">,
): { facts: PrFacts[]; work: ReadonlyMap<number, PrWork> } {
  const runs = reader.runs();
  const tasks = groupBy(
    runs.filter((run) => run.taskKey && !isFollowUp(run)),
    (run) => run.taskKey ?? "",
  );
  const found = [...runsByPr(prs, runs)].map(([pr, linked]) => {
    const chainOf = (run: PrWorkRun) =>
      withDeferredRuns(run, linked, tasks.get(run.taskKey ?? "") ?? []);
    const opener = openingRun(pr, linked, tasks.get(pr.taskKey ?? "") ?? []);
    // The runs up to the opening; later runs on the PR do not change who implemented it.
    const opening = opener ? chainOf(opener) : [];
    const later = linked.filter((run) => !isFollowUp(run)).flatMap(chainOf);
    const taskRuns = [...new Set([...opening, ...later])];
    return { pr, opener, opening, taskRuns, followUps: linked.filter(isFollowUp) };
  });
  const work = reader.work(
    found.flatMap(({ taskRuns, followUps }) => [...taskRuns, ...followUps].map(({ id }) => id)),
  );
  const facts = found.map(({ pr, opener, opening, taskRuns, followUps }): PrFacts => {
    // A run that only resumed the delivery implemented nothing: a deferred run did.
    const implementation =
      opening.filter((run) => implementCall(work.get(run.id))).at(-1) ?? opener;
    const call = implementation && implementCall(work.get(implementation.id));
    return {
      pr,
      ...(implementation ? { implementation } : {}),
      taskRuns,
      followUps,
      harness: call?.harness ?? opener?.harness ?? "unknown",
      ...(call?.model ? { model: call.model } : {}),
    };
  });
  return { facts, work };
}

function prSize(changedLines: number | undefined): PrSize {
  if (changedLines === undefined) return "unknown";
  if (changedLines <= 150) return "up-to-150";
  if (changedLines <= 400) return "151-400";
  return changedLines <= 900 ? "401-900" : "over-900";
}

/** Whether a follow-up of this origin worked on the PR; an abandoned run never got to. */
function hadRun(facts: PrFacts, origin: "ci_fix" | "pr_mention"): boolean {
  return facts.followUps.some((run) => run.origin === origin && run.status !== "abandoned");
}

function countOutcomes(
  facts: readonly PrFacts[],
  work: ReadonlyMap<number, PrWork>,
): PrOutcomeCounts {
  const outcomes = { open: 0, merged: 0, closed: 0, unknown: 0 };
  const verify = { prs: 0, rounds: 0 };
  const mergeTimes: number[] = [];
  for (const { pr, implementation, taskRuns } of facts) {
    outcomes[pr.outcome] += 1;
    const rounds = taskRuns.reduce((sum, run) => sum + (work.get(run.id)?.verifyRounds ?? 0), 0);
    if (rounds > 0) {
      verify.prs += 1;
      verify.rounds += rounds;
    }
    const startedAt = implementation?.startedAt;
    if (pr.mergedAt !== undefined && startedAt !== undefined && pr.mergedAt >= startedAt) {
      mergeTimes.push(pr.mergedAt - startedAt);
    }
  }
  return {
    prs: facts.length,
    merged: outcomes.merged,
    closed: outcomes.closed,
    open: outcomes.open,
    unknownOutcome: outcomes.unknown,
    ciFixPrs: facts.filter((fact) => hadRun(fact, "ci_fix")).length,
    feedbackPrs: facts.filter((fact) => hadRun(fact, "pr_mention")).length,
    verify,
    timeToMerge: { prs: mergeTimes.length, medianMs: median(mergeTimes) },
  };
}

function openedPerWeek(facts: readonly PrFacts[]): RunStatsWeek[] {
  return [...groupBy(facts, ({ pr }) => weekStartIso(pr.openedAt))]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([weekStart, opened]) => ({ weekStart, count: opened.length }));
}

/** Count the outcomes of a set of PRs, in total and by size. */
export function countBySize(
  facts: readonly PrFacts[],
  work: ReadonlyMap<number, PrWork>,
): SizedPrOutcomes {
  return {
    ...countOutcomes(facts, work),
    bySize: PR_SIZES.flatMap((size) => {
      const sized = facts.filter(({ pr }) => prSize(pr.changedLines) === size);
      return sized.length > 0 ? [{ size, ...countOutcomes(sized, work) }] : [];
    }),
  };
}

function groupOf(facts: readonly PrFacts[], work: ReadonlyMap<number, PrWork>): PrOutcomeGroup {
  const [{ harness, model }] = facts;
  return {
    harness,
    ...(model ? { model } : {}),
    ...countBySize(facts, work),
    perWeek: openedPerWeek(facts),
  };
}

/** Mean tokens per PR, given the calls of each. */
function averageTokens(prCalls: readonly PrWorkCall[][]): AgentStreamUsage {
  const calls = prCalls.flat();
  return Object.fromEntries(
    TOKEN_FIELDS.flatMap((field) => {
      let sum = 0;
      for (const call of calls) {
        const tokens = call.usage?.[field];
        if (tokens === undefined) return [];
        sum += tokens;
      }
      return [[field, Math.round(sum / prCalls.length)]];
    }),
  );
}

/** Average the tokens of the merged ones among these PRs, by the harness that spent them. */
export function tokensPerMergedPr(
  facts: readonly PrFacts[],
  work: ReadonlyMap<number, PrWork>,
): HarnessMergedPrTokens[] {
  const byHarness = new Map<string, PrWorkCall[][]>();
  for (const { pr, taskRuns, followUps } of facts) {
    if (pr.outcome !== "merged") continue;
    const calls = [...taskRuns, ...followUps]
      .flatMap((run) => work.get(run.id)?.calls ?? [])
      .filter((call) => call.finished);
    for (const [harness, own] of groupBy(calls, (call) => call.harness)) {
      const prs = byHarness.get(harness) ?? [];
      prs.push(own);
      byHarness.set(harness, prs);
    }
  }
  return [...byHarness]
    .map(([harness, prCalls]) => {
      // A stopped call can report its input but not its output.
      const complete = prCalls.filter((calls) =>
        calls.every(
          ({ usage }) => usage?.inputTokens !== undefined && usage.outputTokens !== undefined,
        ),
      );
      return {
        harness,
        mergedPrs: prCalls.length,
        prsWithTokens: complete.length,
        ...(complete.length > 0 ? { average: averageTokens(complete) } : {}),
      };
    })
    .sort((a, b) => b.mergedPrs - a.mergedPrs || a.harness.localeCompare(b.harness));
}

/**
 * Group PRs by the harness and model of the agent call that implemented them.
 *
 * @param prs - Agent PRs opened in the window
 * @param reader - Runs and their agent calls
 */
export function computePrOutcomes(
  prs: readonly AgentPrStatsRow[],
  reader: Pick<RunPrWorkReader, "runs" | "work">,
): PrOutcomes {
  if (prs.length === 0) return { prs: 0, groups: [], tokensPerMergedPr: [] };
  const { facts, work } = collectFacts(prs, reader);
  const groups = groupBy(facts, ({ harness, model }) => JSON.stringify([harness, model ?? null]));
  return {
    prs: prs.length,
    groups: [...groups]
      .sort(([keyA, a], [keyB, b]) => b.length - a.length || keyA.localeCompare(keyB))
      .map(([, group]) => groupOf(group, work)),
    tokensPerMergedPr: tokensPerMergedPr(facts, work),
  };
}
