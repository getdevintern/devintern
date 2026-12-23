/**
 * Relayed v2 GitLab code-host events drive registered-MR jobs offline.
 *
 * A real `devintern worker` long-polls a loopback {@link FakeRelay} and talks
 * to a loopback {@link FakeGitlabForge} (behind {@link GitlabForgeProxy}, which
 * adds the project-membership route the registered-MR poller needs). Git
 * fetch/push is rewritten onto a local bare repository. `poll_interval` is
 * far longer than the test, so after the startup tick (which runs before the
 * MR is registered) only a relay envelope can make the worker look at the MR.
 *
 * - `change.feedback` for registered MR !1 runs address-review on the forge's
 *   unresolved reviewer discussion, pushes a commit, and replies; a redelivery
 *   of the same `deliveryId` is deduplicated before any forge request.
 * - Envelopes the acquirer must ignore (v1 with `codeHost`, provider/source
 *   mismatch, no change/branch/headSha, unregistered project or IID) are
 *   acknowledged without a job or forge request, and the cursor moves past
 *   them so a later valid envelope still runs.
 * - `change.changed` for a registered MR that conflicts with its target runs
 *   conflict resolution once, after which the branch merges cleanly.
 *
 * - `ci.changed` for a registered MR whose current head has a failed pipeline
 *   reads the pipeline, job, and trace and runs CI repair once. A passing
 *   pipeline, a stale head SHA (after the repair commit), and a redelivered
 *   `deliveryId` run nothing; the cursor still advances past each.
 * - A `ci.changed` envelope that names the change only by `ref.headSha` still
 *   resolves the registered MR and runs CI repair.
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { FakeRelayEnvelope } from "../../helpers/fake-relay";
import type { Owned } from "../../helpers/relay-gitlab-harness";
import {
  AGENT_BRANCH,
  agentRuns,
  agentStartSince,
  ciRequests,
  ciScenario,
  diagnostics,
  expectCiRepair,
  expectNoSecretLeaks,
  FEEDBACK_SOURCE,
  gitOutput,
  JOB_TIMEOUT_MS,
  MERGED_GREETING,
  mergeTreeStatus,
  openHarness,
  PROJECT_PATH,
  pipelinesFor,
  processedEvents,
  pushLines,
  registerMergeRequest,
  RELAY_START_BOUND_MS,
  release,
  revParse,
  showFile,
  waitForCursor,
} from "../../helpers/relay-gitlab-harness";
import { cliPath } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

cliTest(
  "relayed v2 GitLab change.feedback runs address-review on a registered MR; ignored envelopes do not pin the cursor",
  async () => {
    const owned: Owned = {};
    let failure: unknown;
    try {
      const marker = `E2EPROMPTMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
      const discussionId = randomBytes(20).toString("hex");
      const harness = await openHarness(owned, {
        review: {
          discussionId,
          noteId: 501,
          body: `Please greet the reviewer instead of the world. E2E_REVIEW_GREETING ${marker}`,
        },
      });
      const { worker, forge, proxy, relay, gitBin, codeHost } = harness;
      registerMergeRequest(harness);
      const headBefore = revParse(gitBin, worker.remote, AGENT_BRANCH);
      const forgeBaseline = forge.requests.length;
      expect(agentRuns(worker), diagnostics(harness)).toEqual([]);

      // Envelope gate. Each variant names the registered MR (or a near miss)
      // but must be acknowledged without reaching the reconciler's forge reads.
      const nonce = randomBytes(6).toString("hex");
      const ignored: FakeRelayEnvelope[] = [
        relay.publishCodeHostEvent({
          eventType: "change.feedback",
          version: 1,
          source: "gitlab",
          codeHost,
          ref: { change: 1 },
          deliveryId: `dlv-v1-${nonce}`,
        }),
        relay.publishCodeHostEvent({
          eventType: "change.feedback",
          source: "github",
          codeHost,
          ref: { change: 1 },
          deliveryId: `dlv-provider-mismatch-${nonce}`,
        }),
        relay.publishCodeHostEvent({
          eventType: "change.feedback",
          source: "gitlab",
          codeHost,
          ref: {},
          deliveryId: `dlv-no-ref-${nonce}`,
        }),
        relay.publishCodeHostEvent({
          eventType: "change.feedback",
          source: "gitlab",
          codeHost: { ...codeHost, projectId: "999", projectPath: "fixture/other" },
          ref: { change: 1 },
          deliveryId: `dlv-unregistered-project-${nonce}`,
        }),
        relay.publishCodeHostEvent({
          eventType: "change.feedback",
          source: "gitlab",
          codeHost,
          ref: { change: 9 },
          deliveryId: `dlv-unregistered-iid-${nonce}`,
        }),
      ];
      const lastIgnored = ignored.at(-1)!;
      await waitForCursor(harness, lastIgnored.seq, "the poll after the ignored envelopes");
      const gated = diagnostics(harness, "after ignored envelopes");
      expect(agentRuns(worker), gated).toEqual([]);
      expect(forge.requests.length, gated).toBe(forgeBaseline);
      expect(proxy.memberLookups, gated).toEqual([]);
      expect(forge.mutations(), gated).toEqual([]);
      expect(revParse(gitBin, worker.remote, AGENT_BRANCH), gated).toBe(headBefore);
      expect(worker.logs, gated).not.toContain("new review feedback");

      // A valid envelope after the ignored ones is still processed.
      const deliveryId = `dlv-feedback-${nonce}`;
      const publishedAt = Date.now();
      const feedback = relay.publishCodeHostEvent({
        eventType: "change.feedback",
        source: "gitlab",
        codeHost,
        ref: { change: 1 },
        deliveryId,
      });
      expect(feedback.seq).toBe(lastIgnored.seq + 1);
      await waitForCursor(
        harness,
        feedback.seq,
        "the address-review job and cursor advance",
        JOB_TIMEOUT_MS,
      );
      const delivered = diagnostics(harness, "after change.feedback");

      const startedAt = agentStartSince(worker, publishedAt);
      expect(startedAt, delivered).toBeDefined();
      expect(startedAt! - publishedAt, delivered).toBeLessThan(RELAY_START_BOUND_MS);
      expect(agentRuns(worker), delivered).toEqual([{ mode: "review", promptMarkers: [marker] }]);
      expect(worker.logs, delivered).toContain(`new review feedback on ${PROJECT_PATH}!1`);

      const headAfter = revParse(gitBin, worker.remote, AGENT_BRANCH);
      expect(headAfter, delivered).not.toBe(headBefore);
      expect(showFile(gitBin, worker.remote, AGENT_BRANCH, "src/greeting.ts"), delivered).toBe(
        'export const greeting = "Hello, reviewer!";\n',
      );
      expect(forge.discussionReplies, delivered).toHaveLength(1);
      expect(forge.discussionReplies[0]?.discussionId, delivered).toBe(discussionId);
      expect(forge.discussionReplies[0]?.body, delivered).toContain(
        "Addressed this feedback in the latest commit.",
      );
      expect(forge.mutations(), delivered).toEqual([
        {
          method: "POST",
          path: expect.stringMatching(
            /^\/api\/v4\/projects\/1\/merge_requests\/1\/discussions\/[^/]+\/notes$/,
          ),
        },
      ]);
      expect(forge.notes, delivered).toEqual([]);
      expect(forge.unexpected, delivered).toEqual([]);
      expect(forge.authFailures, delivered).toEqual([]);
      expect(proxy.memberLookups.length, delivered).toBeGreaterThan(0);
      expect(processedEvents(worker.dbPath, FEEDBACK_SOURCE), delivered).toContain(
        `${codeHost.instanceUrl}:1!1:note:501`,
      );

      // Relay dedupe covers code-host envelopes: a redelivery of the same
      // deliveryId under a new seq is skipped before the reconciler, so the
      // forge is not even read.
      const forgeBeforeReplay = forge.requests.length;
      const replay = relay.publishCodeHostEvent({
        eventType: "change.feedback",
        source: "gitlab",
        codeHost,
        ref: { change: 1 },
        deliveryId,
      });
      await waitForCursor(harness, replay.seq, "the poll after the replayed delivery");
      const replayed = diagnostics(harness, "after replay");
      expect(agentRuns(worker), replayed).toHaveLength(1);
      expect(forge.requests.length, replayed).toBe(forgeBeforeReplay);
      expect(forge.discussionReplies, replayed).toHaveLength(1);
      expect(revParse(gitBin, worker.remote, AGENT_BRANCH), replayed).toBe(headAfter);

      expect(
        relay.requests.every((request) => request.authorized),
        replayed,
      ).toBe(true);
      expect(relay.unexpectedRequests, replayed).toEqual([]);
      expect(worker.running, replayed).toBe(true);
      expectNoSecretLeaks(harness);
    } catch (error) {
      failure = error;
    } finally {
      await release(owned, failure);
    }
    if (failure) throw failure;
  },
  240_000,
);

cliTest(
  "relayed v2 GitLab change.changed resolves a conflicting registered MR once",
  async () => {
    const owned: Owned = {};
    let failure: unknown;
    try {
      const harness = await openHarness(owned, { conflict: true });
      const { worker, forge, relay, gitBin, codeHost } = harness;
      const headSha = revParse(gitBin, worker.remote, AGENT_BRANCH);
      const baseSha = revParse(gitBin, worker.remote, worker.baseBranch);
      const mergeBaseSha = gitOutput(gitBin, worker.remote, [
        "merge-base",
        `refs/heads/${AGENT_BRANCH}`,
        `refs/heads/${worker.baseBranch}`,
      ]);
      expect(mergeTreeStatus(gitBin, worker.remote, worker.baseBranch, AGENT_BRANCH)).toBe(1);
      registerMergeRequest(harness);
      expect(agentRuns(worker), diagnostics(harness)).toEqual([]);
      expect(pushLines(harness.gitLog), diagnostics(harness)).toEqual([]);

      const nonce = randomBytes(6).toString("hex");
      const publishedAt = Date.now();
      const changed = relay.publishCodeHostEvent({
        eventType: "change.changed",
        source: "gitlab",
        codeHost,
        ref: { change: 1, branch: AGENT_BRANCH, headSha },
        deliveryId: `dlv-changed-${nonce}`,
      });
      await waitForCursor(
        harness,
        changed.seq,
        "the conflict job and cursor advance",
        JOB_TIMEOUT_MS,
      );
      const resolved = diagnostics(harness, "after change.changed");

      const startedAt = agentStartSince(worker, publishedAt);
      expect(startedAt, resolved).toBeDefined();
      expect(startedAt! - publishedAt, resolved).toBeLessThan(RELAY_START_BOUND_MS);
      expect(agentRuns(worker), resolved).toEqual([{ mode: "conflict" }]);
      expect(showFile(gitBin, worker.remote, AGENT_BRANCH, "src/greeting.ts"), resolved).toBe(
        MERGED_GREETING,
      );
      // The target is untouched; the MR branch now merges into it cleanly.
      expect(revParse(gitBin, worker.remote, worker.baseBranch), resolved).toBe(baseSha);
      expect(
        mergeTreeStatus(gitBin, worker.remote, worker.baseBranch, AGENT_BRANCH),
        resolved,
      ).toBe(0);
      expect(
        gitOutput(gitBin, worker.remote, [
          "rev-list",
          "--parents",
          "-n",
          "1",
          `refs/heads/${AGENT_BRANCH}`,
        ])
          .split(/\s+/)
          .slice(1),
        resolved,
      ).toEqual([headSha, baseSha]);
      expect(pushLines(harness.gitLog), resolved).toEqual([
        `push origin refs/heads/${AGENT_BRANCH}:refs/heads/${AGENT_BRANCH}`,
      ]);
      expect(processedEvents(worker.dbPath, FEEDBACK_SOURCE), resolved).toContain(
        `sync:${codeHost.instanceUrl}:1!1:${mergeBaseSha}:${headSha}`,
      );
      expect(
        forge.mutations().every((request) => request.path.endsWith("/merge_requests/1/notes")),
        resolved,
      ).toBe(true);
      expect(forge.unexpected, resolved).toEqual([]);
      expect(forge.authFailures, resolved).toEqual([]);

      // Another change.changed hint for the now-mergeable MR runs nothing.
      const again = relay.publishCodeHostEvent({
        eventType: "change.changed",
        source: "gitlab",
        codeHost,
        ref: { change: 1 },
        deliveryId: `dlv-changed-again-${nonce}`,
      });
      await waitForCursor(harness, again.seq, "the poll after the second change.changed");
      const settled = diagnostics(harness, "after second change.changed");
      expect(agentRuns(worker), settled).toEqual([{ mode: "conflict" }]);
      expect(pushLines(harness.gitLog), settled).toHaveLength(1);

      expect(
        relay.requests.every((request) => request.authorized),
        settled,
      ).toBe(true);
      expect(relay.unexpectedRequests, settled).toEqual([]);
      expect(worker.running, settled).toBe(true);
      expectNoSecretLeaks(harness);
    } catch (error) {
      failure = error;
    } finally {
      await release(owned, failure);
    }
    if (failure) throw failure;
  },
  240_000,
);

cliTest(
  "relayed v2 GitLab ci.changed runs CI repair once on a failed head; passing, stale, and redelivered envelopes run nothing",
  async () => {
    const owned: Owned = {};
    let failure: unknown;
    try {
      const fixture = ciScenario();
      const harness = await openHarness(owned, { ci: fixture.ci });
      const { worker, forge, relay, gitBin, codeHost } = harness;
      registerMergeRequest(harness);
      const headBefore = revParse(gitBin, worker.remote, AGENT_BRANCH);
      const nonce = randomBytes(6).toString("hex");
      expect(agentRuns(worker), diagnostics(harness)).toEqual([]);

      // A passing pipeline on the current head: CI is read, no trace, no run.
      forge.setCiStatus("success");
      const passingFrom = forge.requests.length;
      const passing = relay.publishCiChanged({
        codeHost,
        ref: { change: 1, headSha: headBefore },
        deliveryId: `dlv-ci-success-${nonce}`,
      });
      await waitForCursor(harness, passing.seq, "the poll after the passing ci.changed");
      const green = diagnostics(harness, "after passing ci.changed");
      expect(ciRequests(forge, passingFrom), green).toContain(pipelinesFor(headBefore));
      expect(
        ciRequests(forge, passingFrom).some((path) => path.endsWith("/trace")),
        green,
      ).toBe(false);
      expect(agentRuns(worker), green).toEqual([]);
      expect(pushLines(harness.gitLog), green).toEqual([]);

      // The pipeline on the same head now fails: one CI repair run.
      forge.setCiStatus("failed");
      const deliveryId = `dlv-ci-failed-${nonce}`;
      const publishedAt = Date.now();
      const failed = relay.publishCiChanged({
        codeHost,
        ref: { change: 1, branch: AGENT_BRANCH, headSha: headBefore },
        deliveryId,
      });
      await waitForCursor(
        harness,
        failed.seq,
        "the CI-repair job and cursor advance",
        JOB_TIMEOUT_MS,
      );
      const repaired = diagnostics(harness, "after failed ci.changed");
      const startedAt = agentStartSince(worker, publishedAt);
      expect(startedAt, repaired).toBeDefined();
      expect(startedAt! - publishedAt, repaired).toBeLessThan(RELAY_START_BOUND_MS);
      const headAfter = expectCiRepair(
        harness,
        headBefore,
        { markers: [fixture.jobMarker, fixture.traceMarker] },
        repaired,
      );

      // A ci.changed for the pre-repair SHA is stale: the worker reads the MR's
      // current head (the repair commit, which has no pipeline) and runs nothing.
      const staleFrom = forge.requests.length;
      const stale = relay.publishCiChanged({
        codeHost,
        ref: { change: 1, headSha: headBefore },
        deliveryId: `dlv-ci-stale-${nonce}`,
      });
      await waitForCursor(harness, stale.seq, "the poll after the stale ci.changed");
      const staleDetail = diagnostics(harness, "after stale ci.changed");
      expect(ciRequests(forge, staleFrom), staleDetail).toContain(pipelinesFor(headAfter));
      expect(ciRequests(forge, staleFrom), staleDetail).not.toContain(pipelinesFor(headBefore));
      expect(
        ciRequests(forge, staleFrom).some((path) => path.endsWith("/trace")),
        staleDetail,
      ).toBe(false);
      expect(agentRuns(worker), staleDetail).toHaveLength(1);
      expect(revParse(gitBin, worker.remote, AGENT_BRANCH), staleDetail).toBe(headAfter);

      // A redelivery of the failed envelope's deliveryId is deduplicated before
      // any forge request, and the cursor still moves past it.
      const forgeBeforeReplay = forge.requests.length;
      const replay = relay.publishCiChanged({
        codeHost,
        ref: { change: 1, branch: AGENT_BRANCH, headSha: headBefore },
        deliveryId,
      });
      await waitForCursor(harness, replay.seq, "the poll after the replayed ci.changed");
      const replayed = diagnostics(harness, "after replayed ci.changed");
      expect(forge.requests.length, replayed).toBe(forgeBeforeReplay);
      expect(agentRuns(worker), replayed).toHaveLength(1);
      expect(pushLines(harness.gitLog), replayed).toHaveLength(1);

      expect(
        relay.requests.every((request) => request.authorized),
        replayed,
      ).toBe(true);
      expect(relay.unexpectedRequests, replayed).toEqual([]);
      expect(worker.running, replayed).toBe(true);
      expectNoSecretLeaks(harness);
    } catch (error) {
      failure = error;
    } finally {
      await release(owned, failure);
    }
    if (failure) throw failure;
  },
  240_000,
);

cliTest(
  "relayed v2 GitLab ci.changed identified only by ref.headSha runs CI repair on the registered MR",
  async () => {
    const owned: Owned = {};
    let failure: unknown;
    try {
      const fixture = ciScenario();
      const harness = await openHarness(owned, { ci: fixture.ci });
      const { worker, relay, gitBin, codeHost } = harness;
      registerMergeRequest(harness);
      const headBefore = revParse(gitBin, worker.remote, AGENT_BRANCH);
      expect(agentRuns(worker), diagnostics(harness)).toEqual([]);

      // No `change` and no `branch`: the acquirer forwards the envelope and the
      // project's registered MRs are reconciled against their current heads.
      const headOnly = relay.publishCiChanged({
        codeHost,
        ref: { headSha: headBefore },
        deliveryId: `dlv-ci-headsha-${randomBytes(6).toString("hex")}`,
      });
      await waitForCursor(
        harness,
        headOnly.seq,
        "the headSha-only CI-repair job and cursor advance",
        JOB_TIMEOUT_MS,
      );
      const detail = diagnostics(harness, "after headSha-only ci.changed");
      expectCiRepair(
        harness,
        headBefore,
        { markers: [fixture.jobMarker, fixture.traceMarker] },
        detail,
      );
      expect(worker.running, detail).toBe(true);
      expectNoSecretLeaks(harness);
    } catch (error) {
      failure = error;
    } finally {
      await release(owned, failure);
    }
    if (failure) throw failure;
  },
  240_000,
);
