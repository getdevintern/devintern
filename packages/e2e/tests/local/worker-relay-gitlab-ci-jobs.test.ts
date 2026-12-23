/**
 * Relayed v2 GitLab envelopes against pipeline shapes beyond one failed job,
 * and `change.changed` addressed only by `ref.headSha`.
 *
 * Same offline fixture as `worker-relay-gitlab-events.test.ts` (shared through
 * `helpers/relay-gitlab-harness.ts`): a real `devintern worker`, a loopback
 * relay, a loopback GitLab forge behind its membership proxy, and a local bare
 * remote. `poll_interval` is an hour, so only a relay envelope starts a job.
 *
 * - A failed pipeline with two failed required jobs, one failed
 *   `allow_failure` job, and one passing job runs one CI repair whose prompt
 *   has both required jobs' names and traces and nothing from the other two.
 * - A failed pipeline whose only failed job is `allow_failure` runs nothing.
 * - A `running` pipeline runs nothing; once it fails, a new `deliveryId` for
 *   the same SHA runs one repair.
 * - `change.changed` carrying only the MR's current `ref.headSha` resolves a
 *   conflicting registered MR, and one carrying an unrelated `headSha` also
 *   reconciles it (observed: the relay matcher ignores `headSha`).
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeGitlabCiJob } from "../../helpers/fake-gitlab-forge";
import { checkedCommand } from "../../helpers/process";
import type { Harness } from "../../helpers/relay-gitlab-harness";
import {
  AGENT_BRANCH,
  agentRuns,
  ciRequests,
  ciScenario,
  diagnostics,
  expectCiRepair,
  expectHealthyRelayRun,
  JOB_ID,
  JOB_TIMEOUT_MS,
  MERGED_GREETING,
  mergeTreeStatus,
  PIPELINE_JOBS_PATH,
  pipelinesFor,
  promptMarker,
  pushLines,
  registerMergeRequest,
  revParse,
  showFile,
  traceFor,
  waitForCursor,
  withRelayHarness,
} from "../../helpers/relay-gitlab-harness";
import { cliPath } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const SECOND_JOB_ID = 4002;
const ALLOW_FAILURE_JOB_ID = 4003;
const PASSING_JOB_ID = 4004;

/** Deliver `ci.changed` for MR !1 at `headSha` and wait for its dispatch to settle. */
async function deliverCiChanged(
  harness: Harness,
  headSha: string,
  deliveryId: string,
  label: string,
): Promise<void> {
  const envelope = harness.relay.publishCiChanged({
    codeHost: harness.codeHost,
    ref: { change: 1, headSha },
    deliveryId,
  });
  await waitForCursor(harness, envelope.seq, label, JOB_TIMEOUT_MS);
}

/** The pipeline was read at `headSha`, but no trace was, and nothing ran or pushed. */
function expectNoCiRun(harness: Harness, from: number, headSha: string, detail: string): void {
  const { worker, forge, gitBin } = harness;
  const paths = ciRequests(forge, from);
  expect(paths, detail).toContain(pipelinesFor(headSha));
  expect(
    paths.some((path) => path.endsWith("/trace")),
    detail,
  ).toBe(false);
  expect(agentRuns(worker), detail).toEqual([]);
  expect(pushLines(harness.gitLog), detail).toEqual([]);
  expect(revParse(gitBin, worker.remote, AGENT_BRANCH), detail).toBe(headSha);
  expect(
    worker.runRecords().filter((run) => run.origin === "ci_fix"),
    detail,
  ).toEqual([]);
  expect(forge.mutations(), detail).toEqual([]);
  expect(forge.unexpected, detail).toEqual([]);
  expect(forge.authFailures, detail).toEqual([]);
}

cliTest(
  "relayed v2 GitLab ci.changed repairs several failed jobs in one run and ignores allow_failure and passing jobs",
  async () => {
    const primary = ciScenario();
    const second = { job: promptMarker("JOBB"), trace: promptMarker("TRACEB") };
    const ignored = {
      allowJob: promptMarker("ALLOWJOB"),
      allowTrace: promptMarker("ALLOWTRACE"),
      passJob: promptMarker("PASSJOB"),
    };
    const extraJobs: FakeGitlabCiJob[] = [
      {
        id: SECOND_JOB_ID,
        name: `lint-${second.job}`,
        status: "failed",
        trace: `$ bun run lint\nE2E_CI_FIX_MARKER lint failed ${second.trace}\nJob failed: exit code 1\n`,
      },
      {
        id: ALLOW_FAILURE_JOB_ID,
        name: `flaky-${ignored.allowJob}`,
        status: "failed",
        allowFailure: true,
        trace: `$ bun run flaky\nflaky check failed ${ignored.allowTrace}\n`,
      },
      { id: PASSING_JOB_ID, name: `build-${ignored.passJob}`, status: "success" },
    ];
    await withRelayHarness({ ci: { ...primary.ci, extraJobs } }, async (harness) => {
      const { worker, forge, gitBin } = harness;
      registerMergeRequest(harness);
      const headBefore = revParse(gitBin, worker.remote, AGENT_BRANCH);
      expect(agentRuns(worker), diagnostics(harness)).toEqual([]);

      await deliverCiChanged(
        harness,
        headBefore,
        `dlv-ci-jobs-${randomBytes(6).toString("hex")}`,
        "the several-jobs CI-repair job and cursor advance",
      );
      const detail = diagnostics(harness, "after several-jobs ci.changed");
      expectCiRepair(
        harness,
        headBefore,
        {
          markers: [primary.jobMarker, primary.traceMarker, second.job, second.trace],
          traceJobIds: [JOB_ID, SECOND_JOB_ID],
        },
        detail,
      );
      const seen = agentRuns(worker)[0]?.promptMarkers ?? [];
      for (const marker of Object.values(ignored)) expect(seen, detail).not.toContain(marker);
      expect(ciRequests(forge), detail).not.toContain(traceFor(ALLOW_FAILURE_JOB_ID));
      expect(ciRequests(forge), detail).not.toContain(traceFor(PASSING_JOB_ID));
      expectHealthyRelayRun(harness, detail);
    });
  },
  240_000,
);

cliTest(
  "relayed v2 GitLab ci.changed runs nothing when the only failed job is allow_failure",
  async () => {
    // The pipeline is served as `failed`, not GitLab's usual `success` for a
    // pipeline whose only failures are allow_failure jobs: a pipeline-level
    // status must not be enough to start a repair, only a required job.
    const { ci } = ciScenario();
    await withRelayHarness({ ci: { ...ci, allowFailure: true } }, async (harness) => {
      const { worker, forge, gitBin } = harness;
      registerMergeRequest(harness);
      const headBefore = revParse(gitBin, worker.remote, AGENT_BRANCH);
      const from = forge.requests.length;

      await deliverCiChanged(
        harness,
        headBefore,
        `dlv-ci-allow-${randomBytes(6).toString("hex")}`,
        "the poll after the allow_failure-only ci.changed",
      );
      const detail = diagnostics(harness, "after allow_failure-only ci.changed");
      expect(ciRequests(forge, from), detail).toContain(PIPELINE_JOBS_PATH);
      expectNoCiRun(harness, from, headBefore, detail);
      expectHealthyRelayRun(harness, detail);
    });
  },
  240_000,
);

cliTest(
  "relayed v2 GitLab ci.changed waits out a running pipeline, then repairs once it fails",
  async () => {
    const fixture = ciScenario();
    await withRelayHarness({ ci: fixture.ci }, async (harness) => {
      const { worker, forge, gitBin } = harness;
      registerMergeRequest(harness);
      const headBefore = revParse(gitBin, worker.remote, AGENT_BRANCH);
      const nonce = randomBytes(6).toString("hex");

      forge.setCiStatus("running");
      const from = forge.requests.length;
      await deliverCiChanged(
        harness,
        headBefore,
        `dlv-ci-running-${nonce}`,
        "the poll after the running ci.changed",
      );
      expectNoCiRun(harness, from, headBefore, diagnostics(harness, "after running ci.changed"));

      // Same SHA, new deliveryId: the running delivery consumed no dedupe key.
      forge.setCiStatus("failed");
      await deliverCiChanged(
        harness,
        headBefore,
        `dlv-ci-failed-${nonce}`,
        "the CI-repair job after the pipeline failed",
      );
      const detail = diagnostics(harness, "after failed ci.changed");
      expectCiRepair(
        harness,
        headBefore,
        { markers: [fixture.jobMarker, fixture.traceMarker] },
        detail,
      );
      expectHealthyRelayRun(harness, detail);
    });
  },
  240_000,
);

/** Move the target branch on the same line again, so the MR conflicts anew. */
async function conflictAgain(harness: Harness): Promise<void> {
  const { worker, gitBin } = harness;
  // The absolute git binary bypasses the worker's logging wrapper, so this
  // push is not counted as one of the worker's pushes.
  const git = (...args: string[]) => checkedCommand([gitBin, ...args], worker.seed, worker.env);
  writeFileSync(join(worker.seed, "src/greeting.ts"), 'export const greeting = "Hello, again!";\n');
  await git("commit", "-am", "Base greeting again");
  await git("push", "origin", worker.baseBranch);
}

cliTest(
  "relayed v2 GitLab change.changed identified only by ref.headSha reconciles the registered MR, whatever SHA it names",
  async () => {
    await withRelayHarness({ conflict: true }, async (harness) => {
      const { worker, relay, gitBin, codeHost } = harness;
      const headSha = revParse(gitBin, worker.remote, AGENT_BRANCH);
      expect(mergeTreeStatus(gitBin, worker.remote, worker.baseBranch, AGENT_BRANCH)).toBe(1);
      registerMergeRequest(harness);
      const nonce = randomBytes(6).toString("hex");

      // The MR's current head, with no `change` and no `branch`.
      const current = relay.publishCodeHostEvent({
        eventType: "change.changed",
        source: "gitlab",
        codeHost,
        ref: { headSha },
        deliveryId: `dlv-changed-headsha-${nonce}`,
      });
      await waitForCursor(harness, current.seq, "the headSha-only conflict job", JOB_TIMEOUT_MS);
      const resolved = diagnostics(harness, "after headSha-only change.changed");
      expect(agentRuns(worker), resolved).toEqual([{ mode: "conflict" }]);
      expect(pushLines(harness.gitLog), resolved).toEqual([
        `push origin refs/heads/${AGENT_BRANCH}:refs/heads/${AGENT_BRANCH}`,
      ]);
      expect(showFile(gitBin, worker.remote, AGENT_BRANCH, "src/greeting.ts"), resolved).toBe(
        MERGED_GREETING,
      );
      expect(
        mergeTreeStatus(gitBin, worker.remote, worker.baseBranch, AGENT_BRANCH),
        resolved,
      ).toBe(0);

      // Observed (unconfirmed intent): a SHA that is no head of any MR still
      // reconciles MR !1, because the relay matcher never compares headSha.
      await conflictAgain(harness);
      expect(mergeTreeStatus(gitBin, worker.remote, worker.baseBranch, AGENT_BRANCH)).toBe(1);
      const unrelated = relay.publishCodeHostEvent({
        eventType: "change.changed",
        source: "gitlab",
        codeHost,
        ref: { headSha: randomBytes(20).toString("hex") },
        deliveryId: `dlv-changed-unrelated-${nonce}`,
      });
      await waitForCursor(harness, unrelated.seq, "the unrelated-headSha poll", JOB_TIMEOUT_MS);
      const detail = diagnostics(harness, "after unrelated-headSha change.changed");
      expect(agentRuns(worker), detail).toEqual([{ mode: "conflict" }, { mode: "conflict" }]);
      expect(pushLines(harness.gitLog), detail).toHaveLength(2);
      expect(mergeTreeStatus(gitBin, worker.remote, worker.baseBranch, AGENT_BRANCH), detail).toBe(
        0,
      );
      expect(harness.forge.unexpected, detail).toEqual([]);
      expect(harness.forge.authFailures, detail).toEqual([]);
      expectHealthyRelayRun(harness, detail);
    });
  },
  240_000,
);
