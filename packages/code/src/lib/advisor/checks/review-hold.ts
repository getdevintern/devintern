/**
 * One kind of auto-merge hold that stops most PRs. States the fact only: the
 * holds are the operator's merge protection, so nothing here may suggest
 * changing them.
 */

import { runEvidence, sampleNeeded, share } from "../check";
import type { AdvisorCheck } from "../check";
import { ADVISOR_WINDOW_DAYS } from "../data";
import type { AdvisorData, AdvisorRun } from "../data";
import type { FindingDraft } from "../types";

const CHECK = "review-hold";
const MIN_PRS = 10;
const HELD_SHARE = 0.4;

/**
 * Hold kinds by the reason the auto-merge gates record (`review/auto-merge.ts`,
 * `auto-merge-ci-gate.ts`, `merge-safety-review.ts`), in matching order. An
 * unrecognized reason has no kind, so it is never counted as "the same" one.
 */
const HOLD_KINDS: readonly { kind: string; label: string; pattern: RegExp }[] = [
  { kind: "agent-review", label: "the agent review did not approve", pattern: /^agent review: / },
  { kind: "ci-checks", label: "CI checks were not green", pattern: /^Ready gate: / },
  {
    kind: "rules-unavailable",
    label: "the review rules could not be read",
    pattern: /^merge-safety rules unavailable: /,
  },
  {
    kind: "deny-path",
    label: "a changed file matches a deny path",
    pattern: / matches deny pattern /,
  },
  {
    kind: "needs-person",
    label: "changes outside the safe paths wait for a person",
    pattern: / need review \(e\.g\. .* and agent review is disabled$/,
  },
  {
    kind: "not-evaluable",
    label: "the change could not be evaluated",
    pattern:
      /too large to (?:evaluate|inline)|^the diff is |^unexpected changed path |^the pull request reports no changed/,
  },
];

function holdKind(run: AdvisorRun): string | undefined {
  if (run.status !== "escalated") return undefined;
  return HOLD_KINDS.find(({ pattern }) => pattern.test(run.reason ?? ""))?.kind;
}

/** The latest auto-merge decision of each PR. */
function latestDecisions(data: AdvisorData): AdvisorRun[] {
  // Newest first: a PR counts by its latest decision, so one merged after a hold was not stopped.
  const latest = new Map<string, AdvisorRun>();
  for (const run of data.runs()) {
    const decided = run.status === "succeeded" || run.status === "escalated";
    if (run.origin !== "auto_merge" || !decided) continue;
    if (!run.repo || run.prNumber === undefined) continue;
    const pr = `${run.repo.toLowerCase()}#${run.prNumber}`;
    if (!latest.has(pr)) latest.set(pr, run);
  }
  return [...latest.values()];
}

export const reviewHold: AdvisorCheck = {
  id: CHECK,
  nextStep: () =>
    "Review the held pull requests; the auto-merge comment on each one names what it waits for.",
  countRuns: (data) => latestDecisions(data).length,
  run(data) {
    const latest = latestDecisions(data);
    const considered = latest.length;
    if (considered < MIN_PRS) {
      return { skipped: sampleNeeded(considered, MIN_PRS, "auto-merge decisions") };
    }
    const findings: FindingDraft[] = [];
    for (const { kind, label } of HOLD_KINDS) {
      const held = latest.filter((run) => holdKind(run) === kind);
      if (held.length < MIN_PRS || held.length / considered < HELD_SHARE) continue;
      findings.push({
        key: `${CHECK}:${kind}`,
        check: CHECK,
        severity: "info",
        title: `Auto-merge often holds PRs: ${label}`,
        detail: `${held.length} of ${considered} PRs auto-merge considered in ${ADVISOR_WINDOW_DAYS} days were held because ${label}.`,
        metric: {
          name: "heldPrShare",
          value: share(held.length, considered),
          count: held.length,
          total: considered,
          max: 1,
          lowerIsBetter: true,
        },
        evidence: runEvidence(held),
        docsPath: "/docs/code/pr-follow-up#auto-merging-safe-prs",
      });
    }
    return { findings };
  },
};
