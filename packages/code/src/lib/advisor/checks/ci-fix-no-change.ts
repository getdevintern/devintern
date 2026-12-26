/** CI repair runs that end without changing anything. */

import { CI_FIX_NO_CHANGES_REASON } from "../../review/ci-fix-no-changes-error";
import { runEvidence, sampleNeeded, share } from "../check";
import type { AdvisorCheck } from "../check";
import { ADVISOR_WINDOW_DAYS, isSettled } from "../data";
import type { AdvisorData } from "../data";

const CHECK = "ci-fix-no-change";
const MIN_RUNS = 10;
const NO_CHANGE_SHARE = 0.25;

const ciRepairs = (data: AdvisorData) =>
  data.runs().filter((run) => run.origin === "ci_fix" && isSettled(run));

export const ciFixNoChange: AdvisorCheck = {
  id: CHECK,
  nextStep: () =>
    "Read what the agent concluded (`devintern worker runs show <id>`): flaky or infrastructure " +
    "failures need a fix in CI, not in the pull request.",
  countRuns: (data) => ciRepairs(data).length,
  run(data) {
    const runs = ciRepairs(data);
    if (runs.length < MIN_RUNS) return { skipped: sampleNeeded(runs.length, MIN_RUNS) };
    // The recorded reason carries a `<stage>: ` prefix.
    const unchanged = runs.filter((run) => run.reason?.includes(CI_FIX_NO_CHANGES_REASON));
    if (unchanged.length / runs.length < NO_CHANGE_SHARE) return { findings: [] };
    return {
      findings: [
        {
          key: `${CHECK}:all`,
          check: CHECK,
          severity: "warning",
          title: "CI repair often changes nothing",
          detail: `${unchanged.length} of ${runs.length} CI repair runs in ${ADVISOR_WINDOW_DAYS} days made no changes.`,
          metric: {
            name: "ciFixNoChangeShare",
            value: share(unchanged.length, runs.length),
            count: unchanged.length,
            total: runs.length,
            max: 1,
            lowerIsBetter: true,
          },
          evidence: runEvidence(unchanged),
          docsPath: "/docs/code/pr-follow-up#ci-failures-on-the-agents-prs",
        },
      ],
    };
  },
};
