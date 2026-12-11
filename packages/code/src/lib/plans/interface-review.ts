/**
 * Runs one paired interface review, on the same machinery as the conformance
 * review. A pair is reviewed once per combination of head commits, counting
 * those of the fix-ups delivered for either side. The verdict is stored as an `interface_verdict` plan event; a `mismatch` raises an
 * `interface_mismatch` trigger for the supervisor.
 */

import type { PlanTrigger } from "../state/plan-supervision";
import type { PlanTask } from "../state/plans";
import type { InjectedTask } from "../state/injected-tasks";
import { deliveredFixes, openPrUrl, unclosedPrUrl } from "./conformance-recheck";
import {
  acceptedMismatches,
  buildInterfacePrompt,
  describeMismatch,
  INTERFACE_MISMATCH_TRIGGER,
  INTERFACE_VERDICT_EVENT,
  latestInterfaceVerdicts,
  pairKey,
  parseInterfaceVerdict,
  parsePair,
} from "./interface-check";
import type { InterfaceSide, InterfaceVerdict } from "./interface-check";
import { CONFORMANCE_ACTOR, runReviewTurn, writeTurnFile } from "./review-turn";
import type { ReviewEnd, ReviewRun, ReviewStores } from "./review-turn";
import { supervisorTurnDir } from "./supervisor-turn";

/** A review that did not produce a verdict, but spent its turn. */
const INTERFACE_FAILED_EVENT = "interface_failed";

interface OpenSide {
  task: PlanTask;
  row: InjectedTask;
  prUrl: string;
}

type Pair<T> = [T, T];

/** The named tasks that have a pull request `prUrlOf` accepts. */
function sidesOf(
  run: ReviewRun,
  stores: ReviewStores,
  localIds: readonly string[],
  prUrlOf: typeof openPrUrl,
): OpenSide[] {
  const tasks = stores.plans.tasks(run.plan.id);
  return localIds.flatMap((localId) => {
    const task = tasks.find((entry) => entry.localId === localId);
    const row = task?.taskKey ? stores.queue.getByTaskKey(task.taskKey) : null;
    const prUrl = row ? prUrlOf(stores.dbPath, row) : undefined;
    return task && row && prUrl ? [{ task, row, prUrl }] : [];
  });
}

/**
 * The two tasks with their open pull requests; null when either no longer has
 * one. A standing mismatch is also compared again after a merge: its fix-up may
 * only run once the pull request it builds on is merged.
 */
function reviewableSides(
  run: ReviewRun,
  stores: ReviewStores,
  pair: Pair<string>,
): Pair<OpenSide> | null {
  const mismatched = latestInterfaceVerdicts(stores.plans, run.plan.id).some(
    (entry) => entry.verdict === "mismatch" && pairKey(entry.pair) === pairKey(pair),
  );
  const sides = sidesOf(run, stores, pair, mismatched ? unclosedPrUrl : openPrUrl);
  return sides.length === 2 ? (sides as Pair<OpenSide>) : null;
}

/** The head commit of each delivered fix-up of either side, as `localId@sha`. */
async function fetchFixHeads(
  run: ReviewRun,
  stores: ReviewStores,
  pair: Pair<string>,
): Promise<string[]> {
  const ids = pair.flatMap((side) =>
    deliveredFixes(stores, run.plan.id, side).map((fix) => fix.localId),
  );
  const others = [...new Set(ids)].filter((id) => !pair.includes(id));
  return Promise.all(
    sidesOf(run, stores, others, unclosedPrUrl).map(
      async (fix) => `${fix.task.localId}@${await run.fetchHead(request(fix))}`,
    ),
  );
}

/** Whether this pair already had its review at these commits. */
function alreadyReviewed(
  run: ReviewRun,
  stores: ReviewStores,
  pair: Pair<string>,
  commits: { heads: Pair<string>; fixHeads: string[] },
): boolean {
  const key = JSON.stringify([pair, commits.heads, commits.fixHeads]);
  return [INTERFACE_VERDICT_EVENT, INTERFACE_FAILED_EVENT].some((kind) =>
    stores.plans
      .eventsOfKind(run.plan.id, kind)
      .some(
        ({ detail }) => JSON.stringify([detail.pair, detail.heads, detail.fixHeads ?? []]) === key,
      ),
  );
}

function request({ task, row, prUrl }: OpenSide) {
  return { prUrl, repo: task.repo, ...(row.team ? { team: row.team } : {}) };
}

/** The prompt of the review, and the diff files it points to. */
function stagePair(
  run: ReviewRun,
  stores: ReviewStores,
  sides: Pair<OpenSide>,
  diffs: Pair<string>,
): { prompt: string; files: string[] } {
  const { plan } = run;
  const turnDir = supervisorTurnDir(run.workspaceDir, plan.id);
  const pair: Pair<string> = [sides[0].task.localId, sides[1].task.localId];
  const side = ({ task, prUrl }: OpenSide, index: number): InterfaceSide => ({
    localId: task.localId,
    title: task.title,
    repo: task.repo,
    brief: task.brief,
    prUrl,
    diff: diffs[index]!,
    diffFile: writeTurnFile(turnDir, `pr-${index + 1}.diff`, diffs[index]!),
    fixes: deliveredFixes(stores, plan.id, task.localId).filter(
      (fix) => !pair.includes(fix.localId),
    ),
  });
  const briefed: Pair<InterfaceSide> = [side(sides[0], 0), side(sides[1], 1)];
  return {
    prompt: buildInterfacePrompt({
      plan: { id: plan.id, title: plan.title, goal: plan.goal, contract: plan.contract },
      sides: briefed,
      accepted: acceptedMismatches(stores.plans, plan.id, pair),
    }),
    files: briefed.map((entry) => entry.diffFile),
  };
}

/** Store the verdict on the plan; a mismatch asks for a supervisor turn. */
function recordVerdict(
  run: ReviewRun,
  stores: ReviewStores,
  sides: Pair<OpenSide>,
  review: { detail: Record<string, unknown>; verdict: InterfaceVerdict },
): void {
  const { verdict, detail } = review;
  const planId = run.plan.id;
  stores.plans.appendEvent(
    planId,
    INTERFACE_VERDICT_EVENT,
    CONFORMANCE_ACTOR,
    { ...detail, verdict: verdict.verdict, items: verdict.items },
    run.now(),
  );
  if (verdict.verdict === "matches") return;
  const [first, second] = sides;
  stores.plans.supervision().addTrigger(
    {
      planId,
      kind: INTERFACE_MISMATCH_TRIGGER,
      // The per-task turn cap needs one task: the later of the two.
      taskKey: second.row.taskKey,
      detail: describeMismatch(
        [first, second].map((side) => ({ localId: side.task.localId, prUrl: side.prUrl })),
        verdict,
      ),
      pair: [first.task.localId, second.task.localId],
    },
    run.now(),
  );
}

/** Review the pair a trigger names, unless it was reviewed at the same commits. */
export async function reviewInterfaces(
  run: ReviewRun,
  stores: ReviewStores,
  trigger: PlanTrigger,
): Promise<ReviewEnd> {
  const pair = parsePair(trigger.pair);
  if (!pair) return "done";
  const note = (kind: string, reason: string, extra: Record<string, unknown> = {}) =>
    stores.plans.appendEvent(
      run.plan.id,
      kind,
      CONFORMANCE_ACTOR,
      { pair, ...extra, reason },
      run.now(),
    );
  const sides = reviewableSides(run, stores, pair);
  if (!sides) {
    note("interface_skipped", "one of the pull requests is no longer open");
    return "done";
  }
  let heads: Pair<string>;
  let fixHeads: string[];
  let diffs: Pair<string>;
  try {
    heads = await Promise.all([run.fetchHead(request(sides[0])), run.fetchHead(request(sides[1]))]);
    fixHeads = await fetchFixHeads(run, stores, pair);
    if (alreadyReviewed(run, stores, pair, { heads, fixHeads })) return "done";
    diffs = await Promise.all([run.fetchDiff(request(sides[0])), run.fetchDiff(request(sides[1]))]);
  } catch (error) {
    note("interface_skipped", `a pull request could not be read: ${(error as Error).message}`);
    return "done";
  }
  const detail = {
    pair,
    heads,
    ...(fixHeads.length > 0 ? { fixHeads } : {}),
    prUrls: sides.map((side) => side.prUrl),
  };
  const { prompt, files } = stagePair(run, stores, sides, diffs);
  const turn = await runReviewTurn(run, prompt, files);
  if (turn.kind === "stop") return "stop";
  if (turn.kind === "failed") {
    note(INTERFACE_FAILED_EVENT, `the review turn failed: ${turn.error}`, detail);
    return "done";
  }
  const parsed = parseInterfaceVerdict(turn.text, pair);
  if (!parsed.ok) {
    note(INTERFACE_FAILED_EVENT, `the reviewer's answer was not usable: ${parsed.error}`, detail);
    return "done";
  }
  recordVerdict(run, stores, sides, { detail, verdict: parsed.verdict });
  return "done";
}
