/** Task runs that need many verification rounds before the work is accepted. */

import { runEvidence, sampleNeeded, share } from "../check";
import type { AdvisorCheck } from "../check";
import { ADVISOR_WINDOW_DAYS, isSettled } from "../data";
import type { AdvisorData } from "../data";

const CHECK = "verify-loops";
const MIN_RUNS = 20;
const MANY_ROUNDS = 3;
const LOOP_SHARE = 0.25;
/** Runs that implement a task: tracker tickets, error monitors, and ad-hoc tasks. */
const TASK_ORIGINS: ReadonlySet<string> = new Set(["task", "error_monitor", "local"]);

/** Settled task runs with their verify rounds. */
function verifiedRuns(data: AdvisorData) {
  const taskRuns = data.runs().filter((run) => TASK_ORIGINS.has(run.origin) && isSettled(run));
  const rounds = data.verifyRounds(taskRuns.map((run) => run.id));
  // A run with no recorded verdict was not verified: it says nothing about rounds.
  return { runs: taskRuns.filter((run) => rounds.has(run.id)), rounds };
}

export const verifyLoops: AdvisorCheck = {
  id: CHECK,
  nextStep: () =>
    "Compare the verify findings of these runs (`devintern worker runs show <id>`) and put what " +
    "keeps coming back into the repository's AGENTS.md or the task descriptions.",
  countRuns: (data) => verifiedRuns(data).runs.length,
  run(data) {
    const { runs, rounds } = verifiedRuns(data);
    if (runs.length < MIN_RUNS) {
      return { skipped: sampleNeeded(runs.length, MIN_RUNS, "verified task runs") };
    }
    const looping = runs.filter((run) => (rounds.get(run.id) ?? 0) >= MANY_ROUNDS);
    if (looping.length / runs.length < LOOP_SHARE) return { findings: [] };
    return {
      findings: [
        {
          key: `${CHECK}:all`,
          check: CHECK,
          severity: "warning",
          title: "Tasks often need many verify rounds",
          detail: `${looping.length} of ${runs.length} verified task runs in ${ADVISOR_WINDOW_DAYS} days needed ${MANY_ROUNDS} or more verify rounds.`,
          metric: {
            name: "verifyLoopShare",
            value: share(looping.length, runs.length),
            count: looping.length,
            total: runs.length,
            max: 1,
            lowerIsBetter: true,
          },
          evidence: runEvidence(looping),
          docsPath: "/docs/code/pipelines#built-in-verification-verify",
        },
      ],
    };
  },
};
