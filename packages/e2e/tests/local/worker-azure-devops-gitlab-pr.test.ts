/**
 * Worker Azure DevOps polling through an offline GitLab forge: the PR path.
 *
 * `worker-azure-devops-polling.test.ts` runs against a bare remote, so no PR
 * is ever opened and only the no-PR actioned marker is covered. Here the repo
 * remote is a loopback GitLab project (`helpers/tracker-forge-pr.ts`), so the
 * real `GitLabMRClient` opens an MR. After the MR, `applyActionedTransition`
 * (`task/actioned-transition.ts`) moves the work item to the project's
 * `prStatus` through `AzureDevOpsTaskTrackerClient.transitionStatus` (a
 * `System.State` JSON patch) and records the PR-created actioned marker, and
 * the acquirer's actioned gate skips the work item until a human edits it.
 *
 * The second test configures a `prStatus` the work-item type does not have.
 * The fake answers the state write with the service's 400 rule-validation
 * error, which must degrade to the local marker without failing the run or
 * reopening the MR.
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
import { FakeAzureDevOpsTracker } from "../../providers/fake-azure-devops";

const SOURCE = "azure-devops";
/** Poll ticks to observe after each settled state, proving nothing else runs. */
const QUIET_TICKS = 3;
/** A state name the fake's work-item type does not have. */
const MISSING_PR_STATUS = "E2E Missing Review";
const BODY = "# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.";

interface Scenario {
  tracker: FakeAzureDevOpsTracker;
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  proxy: RecordingProxy;
  key: string;
  branch: string;
  secrets: string[];
  /** Ticks of the user's task query (not detector deltas). */
  waitForTicks: (ticks: number) => Promise<void>;
  detail: () => string;
}

/**
 * Seed one work item, a worker whose repo remote is the forge, and the Azure
 * DevOps states in `.devintern-code/settings.json` (what the task child reads
 * for the project key), then run `body` and release everything.
 */
async function withScenario(
  prStatus: (tracker: FakeAzureDevOpsTracker) => string,
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  const pat = randomToken("E2EAZDO");
  const forgeToken = randomToken("E2EGITLAB");
  // The PAT travels as `Basic base64(":PAT")`; scan for that form too.
  const secrets = [pat, forgeToken, Buffer.from(`:${pat}`).toString("base64")];
  const marker = `E2EAZPR${crypto.randomUUID().replace(/-/g, "").toUpperCase()}`;
  // Matches the work item in every state, so only the actioned gate can keep
  // it from running again.
  const taskQuery = `SELECT [System.Id] FROM WorkItems WHERE [System.Tags] CONTAINS '${marker}'`;

  const tracker = new FakeAzureDevOpsTracker({ realClock: true, pat });
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    worker = new WorkerFixture({
      tracker: "azure-devops",
      rootPrefix: "devintern-e2e-worker-azdo-pr-",
      // No --skip-comments: the run must comment on and transition the item.
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [`task_query = ${JSON.stringify(taskQuery)}`, "poll_interval = 1"].join(
        "\n",
      ),
      env: { ...tracker.environment(), ...proxyEnvironment(proxy.url) },
    });
    const w = worker;
    const item = await tracker.createTicket({
      title: "Expand the greeting",
      body: `${BODY}\n`,
      labels: [marker],
    });
    const branch = `feature/${item.key.toLowerCase()}`;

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
      `${JSON.stringify(buildTrackerSettings("azure-devops", tracker.projectKey(), statuses), null, 2)}\n`,
    );
    const seedGit = (...args: string[]) => checkedCommand(["git", ...args], w.seed, w.env);
    await seedGit("add", "-f", ".devintern-code/settings.json");
    await seedGit("commit", "-m", "Configure Azure DevOps project states");
    await seedGit("push");

    forge = await startForgeRemote(w, { gitBin, sourceBranch: branch, token: forgeToken });
    const f = forge;
    const p = proxy;
    await body({
      tracker,
      worker: w,
      forge: f,
      proxy: p,
      key: item.key,
      branch,
      secrets,
      waitForTicks: (ticks) =>
        waitForPollTicks(
          w,
          () => tracker.wiqlRequests,
          (request) => request.query === taskQuery,
          ticks,
        ),
      detail: () =>
        redactSecrets(
          [
            `forge requests: ${JSON.stringify(f.requests)}`,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
            `forge auth failures: ${JSON.stringify(f.authFailures)}`,
            `merge requests: ${JSON.stringify(f.mergeRequests.map((mr) => ({ ...mr, description: mr.description.length })))}`,
            `state writes: ${JSON.stringify(tracker.stateWrites)}`,
            `wiql: ${JSON.stringify(tracker.wiqlRequests.slice(-10))}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `actioned: ${JSON.stringify(w.actionedTask(SOURCE, item.key))}`,
            `proxy: ${JSON.stringify(p.requests())}`,
            `azure devops unexpected: ${JSON.stringify(tracker.unexpectedRequests)}`,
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
        ["fake Azure DevOps server", () => tracker.cleanup()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      secrets,
    );
  }
  if (failure) throw failure;
}

/** Applied (`200`) or rejected (`400`) state writes for one work item. */
function stateWrites(s: Scenario): Array<[string, number]> {
  return s.tracker.stateWrites
    .filter((entry) => entry.key === s.key)
    .map((entry) => [entry.state, entry.status]);
}

/** Start the worker and wait for the first polled run to complete with one MR. */
async function pickUp(s: Scenario) {
  s.worker.start();
  await s.worker.waitForReady();
  await s.worker.waitForOutput(
    new RegExp(`\\[poll:azure-devops\\] ${s.key} completed`),
    90_000,
    "the polled work item to complete",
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
  expect(s.tracker.hyperlinks(s.key), s.detail()).toEqual([mr.webUrl]);
  expect(w.logs, s.detail()).toContain(`Recorded ${s.key} as actioned`);
  expect(w.logs, s.detail()).not.toContain(`Recorded ${s.key} as actioned (no PR)`);
  return { mr, comments: comments.length };
}

/** Later ticks skip the work item as PR-actioned: no run, MR POST, or comment. */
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
  expect(s.tracker.unexpectedRequests, s.detail()).toEqual([]);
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
  "worker opens one GitLab MR for a polled Azure DevOps work item, moves it to Resolved, and skips it as PR-actioned",
  async () => {
    await withScenario(
      (tracker) => tracker.statuses.pr,
      async (s) => {
        const { tracker, worker: w, forge: f, key } = s;
        const { inProgress, pr: review } = tracker.statuses;

        // 1. Pickup opens exactly one MR and moves the work item to review.
        const { mr, comments } = await pickUp(s);
        expect(stateWrites(s), s.detail()).toEqual([
          [inProgress, 200],
          [review, 200],
        ]);
        expect(await tracker.getStatus(key), s.detail()).toBe(review);
        expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
          verified: 1,
          pending: 0,
          transitioned: 1,
          transition_status: review,
        });

        // 2. Later ticks skip it as PR-actioned.
        await assertSkippedAsActioned(s, 1, comments);

        // 3. A human edit (bumps `System.ChangedDate`) re-arms it exactly once.
        const stampBefore = tracker.changedDate(key);
        await tracker.editTicket(key, { body: `${BODY} Also keep the export name.\n` });
        expect(tracker.changedDate(key)).not.toBe(stampBefore);
        await w.waitFor(
          "the edited work item to run again",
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
        expect(stateWrites(s).at(-1), s.detail()).toEqual([review, 200]);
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
  "worker keeps the MR and records a local actioned marker when Azure DevOps rejects the pr_status state",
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
        // The product asked for exactly the configured state, the fake
        // rejected it, and the work item stays in progress.
        expect(stateWrites(s), s.detail()).toEqual([
          [tracker.statuses.inProgress, 200],
          [MISSING_PR_STATUS, 400],
        ]);
        expect(await tracker.getStatus(key), s.detail()).toBe(tracker.statuses.inProgress);
        expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
          verified: 1,
          pending: 0,
          transitioned: 0,
          transition_status: null,
        });

        await assertSkippedAsActioned(s, 1, comments);
        expect(s.forge.mergeRequests, s.detail()).toHaveLength(1);
        expect(stateWrites(s), s.detail()).toHaveLength(2);
        await assertHygiene(s);
      },
    );
  },
  120_000,
);
