/**
 * Runs one paired interface review, on the same machinery as the conformance
 * review. A pair is reviewed once per combination of head commits. The verdict
 * is stored as an `interface_verdict` plan event; a `mismatch` raises an
 * `interface_mismatch` trigger for the supervisor.
 */

import type { PlanTrigger } from "../state/plan-supervision";
import type { PlanTask } from "../state/plans";
import type { InjectedTask } from "../state/injected-tasks";
import { deliveredFixes, openPrUrl } from "./conformance-recheck";
import {
  buildInterfacePrompt,
  describeMismatch,
  INTERFACE_MISMATCH_TRIGGER,
  INTERFACE_VERDICT_EVENT,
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

/** The two tasks with their open pull requests; null when either no longer has one. */
function openSides(
  run: ReviewRun,
  stores: ReviewStores,
  pair: Pair<string>,
): Pair<OpenSide> | null {
  const tasks = stores.plans.tasks(run.plan.id);
  const sides = pair.flatMap((localId) => {
    const task = tasks.find((entry) => entry.localId === localId);
    const row = task?.taskKey ? stores.queue.getByTaskKey(task.taskKey) : null;
    const prUrl = row ? openPrUrl(stores.dbPath, row) : undefined;
    return task && row && prUrl ? [{ task, row, prUrl }] : [];
  });
  return sides.length === 2 ? (sides as Pair<OpenSide>) : null;
}

/** Whether this pair already had its review at these head commits. */
function alreadyReviewed(
  run: ReviewRun,
  stores: ReviewStores,
  pair: Pair<string>,
  heads: Pair<string>,
): boolean {
  const key = JSON.stringify([pair, heads]);
  return [INTERFACE_VERDICT_EVENT, INTERFACE_FAILED_EVENT].some((kind) =>
    stores.plans
      .eventsOfKind(run.plan.id, kind)
      .some((event) => JSON.stringify([event.detail.pair, event.detail.heads]) === key),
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
  const pair = sides.map((side) => side.task.localId);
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
  const sides = openSides(run, stores, pair);
  if (!sides) {
    note("interface_skipped", "one of the pull requests is no longer open");
    return "done";
  }
  let heads: Pair<string>;
  let diffs: Pair<string>;
  try {
    heads = await Promise.all([run.fetchHead(request(sides[0])), run.fetchHead(request(sides[1]))]);
    if (alreadyReviewed(run, stores, pair, heads)) return "done";
    diffs = await Promise.all([run.fetchDiff(request(sides[0])), run.fetchDiff(request(sides[1]))]);
  } catch (error) {
    note("interface_skipped", `a pull request could not be read: ${(error as Error).message}`);
    return "done";
  }
  const detail = { pair, heads, prUrls: sides.map((side) => side.prUrl) };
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
