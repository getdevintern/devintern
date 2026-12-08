/**
 * Worker Linear polling through an offline GitLab forge: the PR path.
 *
 * `worker-linear-polling.test.ts` runs against a bare remote, so no PR is ever
 * opened and only the no-PR actioned marker is covered. Here the repo remote
 * is a loopback GitLab project (`helpers/tracker-forge-pr.ts`), so the real
 * `GitLabMRClient` opens an MR. After the MR, `applyActionedTransition`
 * (`task/actioned-transition.ts`) moves the issue to the project's `prStatus`
 * through `LinearTaskTrackerClient.transitionStatus` (team workflow-state
 * lookup by name, then `IssueUpdate.stateId`) and records the PR-created
 * actioned marker, and the acquirer's actioned gate skips the issue until a
 * human edits it.
 *
 * The second test configures a `prStatus` the team does not have. The client
 * throws "Workflow state ... not found", which must degrade to the local
 * marker without failing the run or reopening the MR.
 *
 * Every server is a loopback fake owned by the test, and a refusing recording
 * proxy proves nothing else was contacted.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  actionedMarker,
  agentPrs,
  countOccurrences,
  mergeRequestPosts,
  redactSecrets,
  releaseAll,
  startForgeRemote,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { IMPLEMENTATION_COMMENT_MARKER } from "../../helpers/tracker-lifecycle";
import { buildTrackerSettings } from "../../helpers/tracker-scenario";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeLinearTracker } from "../../providers/fake-linear";

const SOURCE = "linear";
/** Poll ticks to observe after each settled state, proving nothing else runs. */
const QUIET_TICKS = 3;
/** A workflow state name the fake team does not have. */
const MISSING_PR_STATUS = "E2E Missing Review";
const BODY = "# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.";

interface Scenario {
  tracker: FakeLinearTracker;
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  proxy: RecordingProxy;
  key: string;
  branch: string;
  marker: string;
  secrets: string[];
  /** Ticks of the user's task query (not detector deltas). */
  waitForTicks: (ticks: number) => Promise<void>;
  detail: () => string;
}

/**
 * Seed one Linear issue, a worker whose repo remote is the forge, and the
 * Linear statuses in `.devintern-code/settings.json` (what the task child
 * reads for team key `ENG`), then run `body` and release everything.
 */
async function withScenario(
  prStatus: (tracker: FakeLinearTracker) => string,
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  const linearToken = randomToken("E2ELINEAR");
  const forgeToken = randomToken("E2EGITLAB");
  const secrets = [linearToken, forgeToken];
  const marker = `E2EPRPOLL${crypto.randomUUID().replace(/-/g, "").toUpperCase()}`;
  // Matches the issue in every workflow state, so only the actioned gate can
  // keep it from running again.
  const query = { description: { containsIgnoreCase: marker } };
  const queryJson = JSON.stringify(query);

  const tracker = new FakeLinearTracker({ clock: "wall", apiKey: linearToken });
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    worker = new WorkerFixture({
      tracker: "linear",
      rootPrefix: "devintern-e2e-worker-linear-pr-",
      // No --skip-comments: the run must comment on and transition the issue.
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [`task_query = ${JSON.stringify(queryJson)}`, "poll_interval = 1"].join(
        "\n",
      ),
      env: { ...tracker.environment(), ...proxyEnvironment(proxy.url) },
    });
    const w = worker;
    const issue = await tracker.createTicket({
      title: "Expand the greeting",
      body: `${BODY}\n\n${marker}\n`,
    });
    const branch = `feature/${issue.key.toLowerCase()}`;

    await w.prepare();
    const statuses = {
      todoStatus: tracker.statuses.todo,
      inProgressStatus: tracker.statuses.inProgress,
      prStatus: prStatus(tracker),
    };
    expect(statuses.prStatus).not.toBe(statuses.inProgressStatus);
    const settingsDir = join(w.seed, ".devintern-code");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, "settings.json"),
      `${JSON.stringify(buildTrackerSettings("linear", tracker.projectKey(), statuses), null, 2)}\n`,
    );
    const seedGit = (...args: string[]) => checkedCommand(["git", ...args], w.seed, w.env);
    await seedGit("add", "-f", ".devintern-code/settings.json");
    await seedGit("commit", "-m", "Configure Linear workflow states");
    await seedGit("push");

    forge = await startForgeRemote(w, { gitBin, sourceBranch: branch, token: forgeToken });
    const f = forge;
    const p = proxy;
    await body({
      tracker,
      worker: w,
      forge: f,
      proxy: p,
      key: issue.key,
      branch,
      marker,
      secrets,
      waitForTicks: (ticks) =>
        waitForPollTicks(
          w,
          () => tracker.searchRequests,
          (request) => JSON.stringify(request.filter) === queryJson,
          ticks,
        ),
      detail: () =>
        redactSecrets(
          [
            `forge requests: ${JSON.stringify(f.requests)}`,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
            `forge auth failures: ${JSON.stringify(f.authFailures)}`,
            `merge requests: ${JSON.stringify(f.mergeRequests.map((mr) => ({ ...mr, description: mr.description.length })))}`,
            `state transitions: ${JSON.stringify(tracker.stateTransitions)}`,
            `operations: ${JSON.stringify(tracker.operations.slice(-20))}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `actioned: ${JSON.stringify(w.actionedTask(SOURCE, issue.key))}`,
            `proxy: ${JSON.stringify(p.requests())}`,
            `linear unexpected: ${JSON.stringify(tracker.unexpectedOperations)}`,
            w.tail(),
          ].join("\n"),
          secrets,
        ),
    });
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake GitLab forge", () => forge?.stop()],
        ["fake Linear server", () => tracker.cleanup()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      secrets,
    );
  }
  if (failure) throw failure;
}

/** Start the worker and wait for the first polled run to complete with one MR. */
async function pickUp(s: Scenario) {
  s.worker.start();
  await s.worker.waitForReady();
  await s.worker.waitForOutput(
    new RegExp(`\\[poll:linear\\] ${s.key} completed`),
    90_000,
    "the polled issue to complete",
  );
  const { forge: f, worker: w } = s;
  expect(f.mergeRequests, s.detail()).toHaveLength(1);
  const mr = f.mergeRequests[0]!;
  expect(mr.sourceBranch, s.detail()).toBe(s.branch);
  expect(mr.targetBranch, s.detail()).toBe(w.baseBranch);
  expect(mr.title, s.detail()).toContain(s.key);
  expect(mergeRequestPosts(f), s.detail()).toBe(1);
  expect(w.logs, s.detail()).toContain(`Merge request created: ${mr.webUrl}`);
  expect(await w.branchFile(s.branch, "src/greeting.ts"), s.detail()).toContain("Hello, world!");
  const runs = w.runRecords(s.key);
  expect(
    runs.map((run) => run.status),
    s.detail(),
  ).toEqual(["succeeded"]);
  expect(runs[0]?.pr_url, s.detail()).toBe(mr.webUrl);
  expect(agentPrs(w.dbPath), s.detail()).toEqual([
    { provider: "gitlab", web_url: mr.webUrl, branch: s.branch },
  ]);
  const comments = await s.tracker.listComments(s.key);
  expect(
    comments.filter((comment) => comment.body.includes(IMPLEMENTATION_COMMENT_MARKER)),
    s.detail(),
  ).toHaveLength(1);
  expect(
    s.tracker.attachments(s.key).map(({ title, url }) => ({ title, url })),
    s.detail(),
  ).toEqual([{ title: `PR #1: ${mr.title}`, url: mr.webUrl }]);
  expect(w.logs, s.detail()).toContain(`Recorded ${s.key} as actioned`);
  expect(w.logs, s.detail()).not.toContain(`Recorded ${s.key} as actioned (no PR)`);
  return { mr, comments: comments.length };
}

/** Later ticks skip the issue as PR-actioned: no run, MR POST, or comment. */
async function assertSkippedAsActioned(s: Scenario, runs: number, comments: number) {
  const mrs = s.forge.mergeRequests.length;
  const picks = countOccurrences(s.worker.logs, `picking up ${s.key}`);
  await s.waitForTicks(QUIET_TICKS);
  expect(s.worker.logs, s.detail()).toContain(
    `skipping ${s.key} (already actioned; no change since the PR)`,
  );
  expect(countOccurrences(s.worker.logs, `picking up ${s.key}`), s.detail()).toBe(picks);
  expect(s.worker.runRecords(s.key), s.detail()).toHaveLength(runs);
  expect(s.forge.mergeRequests, s.detail()).toHaveLength(mrs);
  expect(mergeRequestPosts(s.forge), s.detail()).toBe(mrs);
  expect(await s.tracker.listComments(s.key), s.detail()).toHaveLength(comments);
}

/** Nothing unexpected, nothing left the machine, no credential anywhere. */
async function assertHygiene(s: Scenario) {
  expect(s.forge.unexpected, s.detail()).toEqual([]);
  expect(s.forge.authFailures, s.detail()).toEqual([]);
  expect(s.tracker.unexpectedOperations, s.detail()).toEqual([]);
  expect(s.tracker.unauthorizedRequests, s.detail()).toBe(0);
  expect(s.proxy.requests(), s.detail()).toEqual([]);
  const posted = [
    ...(await s.tracker.listComments(s.key)).map((comment) => comment.body),
    ...s.forge.mergeRequests.flatMap((entry) => [entry.title, entry.description]),
    ...s.forge.notes,
  ];
  expect(tokenResidue(s.worker, s.secrets, posted), "credential residue").toEqual([]);
  expect(s.worker.running, s.detail()).toBe(true);
}

test.skipIf(!existsSync(cliPath))(
  "worker opens one GitLab MR for a polled Linear issue, moves it to In Review, and skips it as PR-actioned",
  async () => {
    await withScenario(
      (tracker) => tracker.statuses.pr,
      async (s) => {
        const { tracker, worker: w, forge: f, key } = s;
        const review = tracker.statuses.pr;

        // 1. Pickup opens exactly one MR and moves the issue to review.
        const { mr, comments } = await pickUp(s);
        expect(
          tracker.stateTransitions.filter((entry) => entry.key === key).map((entry) => entry.state),
          s.detail(),
        ).toEqual([tracker.statuses.inProgress, review]);
        expect(await tracker.getStatus(key), s.detail()).toBe(review);
        expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
          verified: 1,
          pending: 0,
          transitioned: 1,
          transition_status: review,
        });

        // 2. Later ticks skip it as PR-actioned.
        await assertSkippedAsActioned(s, 1, comments);

        // 3. A human edit (bumps `updatedAt`) re-arms it exactly once.
        const stampBefore = tracker.updatedAt(key);
        await tracker.editTicket(key, {
          body: `${BODY} Also keep the export name.\n\n${s.marker}\n`,
        });
        expect(tracker.updatedAt(key)).not.toBe(stampBefore);
        await w.waitFor(
          "the edited issue to run again",
          () =>
            w.runRecords(key).length >= 2 && countOccurrences(w.logs, `${key} completed`) >= 2
              ? true
              : undefined,
          90_000,
        );
        await s.waitForTicks(QUIET_TICKS);
        expect(countOccurrences(w.logs, `picking up ${key}`), s.detail()).toBe(2);
        expect(
          w.runRecords(key).map((run) => run.status),
          s.detail(),
        ).toEqual(["succeeded", "succeeded"]);
        // No MR is opened twice from one source branch and the first MR is
        // unchanged. Whether the re-run should open a second MR from a fresh
        // branch is an unconfirmed observation (coverage file), so the MR
        // count after the re-run is not asserted.
        const sources = f.mergeRequests.map((entry) => entry.sourceBranch);
        expect(new Set(sources).size, s.detail()).toBe(sources.length);
        expect(f.mergeRequests[0], s.detail()).toEqual(mr);
        const rerunUrl = w.runRecords(key)[1]?.pr_url ?? null;
        expect(rerunUrl, s.detail()).not.toBeNull();
        expect(
          f.mergeRequests.map((entry) => entry.webUrl),
          s.detail(),
        ).toContain(rerunUrl ?? "");
        expect(await tracker.getStatus(key), s.detail()).toBe(review);
        expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
          verified: 1,
          transitioned: 1,
          transition_status: review,
        });
        expect(w.logs.slice(w.logs.lastIndexOf(`${key} completed`)), s.detail()).toContain(
          `skipping ${key} (already actioned; no change since the PR)`,
        );
        expect(mergeRequestPosts(f), s.detail()).toBe(f.mergeRequests.length);

        // 4. Hygiene.
        await assertHygiene(s);
      },
    );
  },
  // Two agent runs with 1s polling; every wait is event-driven.
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker keeps the MR and records a local actioned marker when Linear has no pr_status workflow state",
  async () => {
    await withScenario(
      () => MISSING_PR_STATUS,
      async (s) => {
        const { tracker, worker: w, key } = s;
        const { comments } = await pickUp(s);
        expect(w.logs, s.detail()).toContain(
          `Failed to transition ${key} to '${MISSING_PR_STATUS}'`,
        );
        expect(w.logs, s.detail()).toContain(
          "PR was created; recording the ticket as actioned locally instead.",
        );
        // Only the in-progress write happened; the issue stays there.
        expect(
          tracker.stateTransitions.filter((entry) => entry.key === key).map((entry) => entry.state),
          s.detail(),
        ).toEqual([tracker.statuses.inProgress]);
        expect(await tracker.getStatus(key), s.detail()).toBe(tracker.statuses.inProgress);
        expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
          verified: 1,
          pending: 0,
          transitioned: 0,
          transition_status: null,
        });

        await assertSkippedAsActioned(s, 1, comments);
        expect(s.forge.mergeRequests, s.detail()).toHaveLength(1);
        await assertHygiene(s);
      },
    );
  },
  120_000,
);
