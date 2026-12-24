/**
 * GitLab CI repair that runs out of attempts, fully offline.
 *
 * Same fixture as `worker-relay-gitlab-ci-jobs.test.ts`, with
 * `CI_FIX_MAX_ATTEMPTS=1`: a relayed `ci.changed` runs the one allowed repair
 * on the failed pipeline of MR !1. The agent either prints the file named by
 * `E2E_CI_NO_CHANGE_FILE` without editing, or fails once through
 * `E2E_FAIL_ONCE_FILE`. The worker then posts its "could not fix" MR note.
 * `poll_interval` is an hour, so only a relay envelope can start more work.
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../../helpers/relay-gitlab-harness";
import {
  AGENT_BRANCH,
  agentRuns,
  ciRequests,
  ciScenario,
  diagnostics,
  expectHealthyRelayRun,
  JOB_ID,
  JOB_TIMEOUT_MS,
  PIPELINE_JOBS_PATH,
  pipelinesFor,
  promptMarker,
  pushLines,
  registerMergeRequest,
  revParse,
  traceFor,
  waitForCursor,
  withRelayHarness,
} from "../../helpers/relay-gitlab-harness";
import { cliPath } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const NOTE_PATH = "/api/v4/projects/1/merge_requests/1/notes";
const SECOND_JOB_ID = 4002;
const EXPLANATION = [
  "The failing job needs a CI/CD variable that this run does not have.",
  "",
  "Next step: add the variable, then re-run the job.",
];
const ANSWER = [
  "E2EOUTSIDEBEFORE: reading the job trace.",
  "<!-- devintern:summary:start -->",
  ...EXPLANATION,
  "<!-- devintern:summary:end -->",
  "E2EOUTSIDEAFTER: done.",
].join("\n");

interface Escalation {
  harness: Harness;
  /** MR head the failed pipeline ran on. */
  head: string;
  jobName: string;
  /** Publish `ci.changed` for that head with a new delivery id and let it settle. */
  deliver: (label: string) => Promise<void>;
}

/** The note the GitLab watcher posts for `jobName` after its only attempt. */
function expectedNote(jobName: string, explained: boolean): string {
  const assessment = explained
    ? "The agent's assessment, from its latest attempt that made no change:\n\n" +
      `> ${EXPLANATION[0]}\n>\n> ${EXPLANATION[2]}\n\n`
    : "";
  return (
    "⚠️ I could not fix the following CI failure(s) automatically after 1 attempt(s):\n\n" +
    `- ${jobName}\n\n` +
    assessment +
    "I have stopped retrying to avoid churn. Push a new commit and I will take another look." +
    (explained ? " Re-running the failed job is also an option." : "")
  );
}

/** One agent run, one failed `ci_fix` run, one MR note, and nothing pushed. */
function expectGivenUp({ harness, head, jobName }: Escalation, explained: boolean): void {
  const { worker, forge, gitBin } = harness;
  const detail = diagnostics(harness, "after giving up");
  expect(forge.notes, detail).toEqual([expectedNote(jobName, explained)]);
  // The note is the only write the forge saw.
  expect(forge.mutations(), detail).toEqual([{ method: "POST", path: NOTE_PATH }]);
  expect(
    agentRuns(worker).map((run) => run.mode),
    detail,
  ).toEqual(["ci"]);
  expect(
    worker
      .runRecords()
      .filter((run) => run.origin === "ci_fix")
      .map((run) => run.status),
    detail,
  ).toEqual(["failed"]);
  expect(pushLines(harness.gitLog), detail).toEqual([]);
  expect(revParse(gitBin, worker.remote, AGENT_BRANCH), detail).toBe(head);
  expect(forge.unexpected, detail).toEqual([]);
  expect(forge.authFailures, detail).toEqual([]);
  expectHealthyRelayRun(harness, detail);
}

/** Run the only allowed repair on MR !1 up to its "could not fix" note. */
async function withEscalation(
  { crash }: { crash: boolean },
  body: (escalation: Escalation) => Promise<void>,
): Promise<void> {
  const { ci } = ciScenario();
  const env = (root: string) => ({
    CI_FIX_MAX_ATTEMPTS: "1",
    E2E_CI_NO_CHANGE_FILE: join(root, "ci-answer.md"),
    // Inert unless the file exists: the next agent run then fails once.
    E2E_FAIL_ONCE_FILE: join(root, "fail-next-agent"),
  });
  await withRelayHarness({ ci, env }, async (harness) => {
    const { worker, forge, relay, gitBin, codeHost } = harness;
    writeFileSync(worker.env.E2E_CI_NO_CHANGE_FILE!, ANSWER);
    if (crash) writeFileSync(worker.env.E2E_FAIL_ONCE_FILE!, "fail\n");
    registerMergeRequest(harness);
    const head = revParse(gitBin, worker.remote, AGENT_BRANCH);

    const deliver = async (label: string) => {
      const envelope = relay.publishCiChanged({
        codeHost,
        ref: { change: 1, headSha: head },
        deliveryId: `dlv-ci-escalation-${randomBytes(6).toString("hex")}`,
      });
      await waitForCursor(harness, envelope.seq, label, JOB_TIMEOUT_MS);
    };
    await deliver("the only CI-repair attempt and its cursor advance");
    await worker.waitFor(
      "the 'could not fix' MR note",
      () => (forge.notes.length > 0 ? true : undefined),
      30_000,
    );
    await body({ harness, head, jobName: ci.jobName, deliver });
  });
}

cliTest(
  "a GitLab CI fix that changes nothing gives up with one MR note quoting the agent",
  async () => {
    await withEscalation({ crash: false }, async (escalation) => {
      expectGivenUp(escalation, true);
      // Positive control for the trace reads the next test expects not to see.
      expect(ciRequests(escalation.harness.forge)).toContain(traceFor(JOB_ID));
    });
  },
  240_000,
);

cliTest(
  "after the GitLab escalation, the same failing head starts no run and adds no note",
  async () => {
    await withEscalation({ crash: false }, async (escalation) => {
      const { harness, head, deliver } = escalation;
      const { forge } = harness;

      /** Deliver again and prove the watcher really re-read the failed pipeline. */
      const redeliver = async (label: string) => {
        const from = forge.requests.length;
        await deliver(label);
        const paths = ciRequests(forge, from);
        const detail = diagnostics(harness, label);
        expect(paths, detail).toContain(pipelinesFor(head));
        expect(paths, detail).toContain(PIPELINE_JOBS_PATH);
        expect(paths, detail).not.toContain(traceFor(JOB_ID));
        expectGivenUp(escalation, true);
      };

      await redeliver("a new delivery for the escalated head");

      // A failure the worker has not seen before, on the same head.
      const second = promptMarker("JOBB");
      forge.addCiJob({
        id: SECOND_JOB_ID,
        name: `lint-${second}`,
        status: "failed",
        trace: "$ bun run lint\nE2E_CI_FIX_MARKER lint failed\n",
      });
      await redeliver("a second failed job on the escalated head");
      expect(ciRequests(forge)).not.toContain(traceFor(SECOND_JOB_ID));
    });
  },
  240_000,
);

cliTest(
  "a GitLab CI fix that crashes gives up with an MR note without an assessment",
  async () => {
    await withEscalation({ crash: true }, async (escalation) => {
      expect(existsSync(escalation.harness.worker.env.E2E_FAIL_ONCE_FILE!)).toBe(false);
      expectGivenUp(escalation, false);
    });
  },
  240_000,
);
