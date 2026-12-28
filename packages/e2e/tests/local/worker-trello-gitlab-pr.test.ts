/**
 * Worker Trello polling through an offline GitLab forge: the PR path.
 *
 * `worker-trello-polling.test.ts` runs against a bare remote, so no PR is ever
 * opened and only the no-PR actioned marker is covered. Here the repo remote
 * is a loopback GitLab project (`helpers/tracker-forge-pr.ts`), so the real
 * `GitLabMRClient` opens an MR. After the MR, `applyActionedTransition`
 * (`task/actioned-transition.ts`) moves the card to the board list named by
 * `prStatus` through `TrelloTaskTrackerClient.transitionStatus` (board list
 * lookup by name, then `PUT /1/cards/:id` with `idList`) and records the
 * PR-created actioned marker, and the acquirer's actioned gate skips the card
 * until a human acts on it.
 *
 * Trello polling reads the board actions feed, so the worker's own list moves
 * and comment are new actions that make the next tick re-run `/search`. The
 * query matches the card in every list, so only the actioned gate can keep it
 * from running again.
 *
 * The second test configures a `prStatus` list the board does not have. The
 * client throws `List "..." not found on board`, which must degrade to the
 * local marker without failing the run or reopening the MR.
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
import { LOADED_WAIT_MS } from "../../helpers/wait-limits";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeTrelloTracker } from "../../providers/fake-trello";

const SOURCE = "trello";
/** Poll ticks to observe after each settled state, proving nothing else runs. */
const QUIET_TICKS = 3;
/** A list name the fake board does not have. */
const MISSING_PR_STATUS = "E2E Missing Review";
const BODY = "# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.";

interface Scenario {
  tracker: FakeTrelloTracker;
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  proxy: RecordingProxy;
  key: string;
  branch: string;
  marker: string;
  secrets: string[];
  /** Ticks of the board actions change detector (every poll tick sends one). */
  waitForTicks: (ticks: number) => Promise<void>;
  /** List names the product moved this card to, in order. */
  moves: () => string[];
  detail: () => string;
}

/**
 * Seed one Trello card, a worker whose repo remote is the forge, and the
 * board's lists in `.devintern-code/settings.json` (what the task child reads
 * for the board short link), then run `body` and release everything.
 */
async function withScenario(
  prStatus: (tracker: FakeTrelloTracker) => string,
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  const trelloKey = randomToken("E2ETRELLOKEY");
  const trelloToken = randomToken("E2ETRELLOTOKEN");
  const forgeToken = randomToken("E2EGITLAB");
  const secrets = [trelloKey, trelloToken, forgeToken];
  const marker = `E2EPRPOLL${crypto.randomUUID().replace(/-/g, "").toUpperCase()}`;
  // No `list:` operator: the card matches in every list, so only the actioned
  // gate can keep it from running again.
  const query = `is:open ${marker}`;

  const tracker = new FakeTrelloTracker({ apiKey: trelloKey, apiToken: trelloToken });
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    worker = new WorkerFixture({
      tracker: "trello",
      rootPrefix: "devintern-e2e-worker-trello-pr-",
      // No --skip-comments: the run must comment on and move the card.
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [`task_query = ${JSON.stringify(query)}`, "poll_interval = 1"].join("\n"),
      env: { ...tracker.environment(), ...proxyEnvironment(proxy.url) },
    });
    const w = worker;
    const card = await tracker.createTicket({
      title: "Expand the greeting",
      body: `${BODY}\n\n${marker}\n`,
    });
    const branch = `feature/${card.key.toLowerCase()}`;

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
      `${JSON.stringify(buildTrackerSettings("trello", tracker.projectKey(), statuses), null, 2)}\n`,
    );
    const seedGit = (...args: string[]) => checkedCommand(["git", ...args], w.seed, w.env);
    await seedGit("add", "-f", ".devintern-code/settings.json");
    await seedGit("commit", "-m", "Configure Trello lists");
    await seedGit("push");

    forge = await startForgeRemote(w, { gitBin, sourceBranch: branch, token: forgeToken });
    const f = forge;
    const p = proxy;
    await body({
      tracker,
      worker: w,
      forge: f,
      proxy: p,
      key: card.key,
      branch,
      marker,
      secrets,
      waitForTicks: (ticks) =>
        waitForPollTicks(
          w,
          () => tracker.boardActionRequests,
          () => true,
          ticks,
          LOADED_WAIT_MS,
        ),
      moves: () =>
        tracker.listMoves.filter((move) => move.key === card.key).map((move) => move.list),
      detail: () =>
        redactSecrets(
          [
            `forge requests: ${JSON.stringify(f.requests)}`,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
            `forge auth failures: ${JSON.stringify(f.authFailures)}`,
            `merge requests: ${JSON.stringify(f.mergeRequests.map((mr) => ({ ...mr, description: mr.description.length })))}`,
            `list moves: ${JSON.stringify(tracker.listMoves)}`,
            `board actions: ${JSON.stringify(tracker.boardActions().slice(0, 20))}`,
            `searches: ${tracker.searchCount}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `actioned: ${JSON.stringify(w.actionedTask(SOURCE, card.key))}`,
            `proxy: ${JSON.stringify(p.requests())}`,
            `trello unexpected: ${JSON.stringify(tracker.unexpectedRequests)}`,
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
        ["fake Trello server", () => tracker.cleanup()],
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
  await s.worker.waitForReady(LOADED_WAIT_MS);
  await s.worker.waitForOutput(
    new RegExp(`\\[poll:trello\\] ${s.key} completed`),
    LOADED_WAIT_MS,
    "the polled card to complete",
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
    s.tracker.attachments.map((attachment) => attachment.url),
    s.detail(),
  ).toEqual([mr.webUrl]);
  expect(w.logs, s.detail()).toContain(`Recorded ${s.key} as actioned`);
  expect(w.logs, s.detail()).not.toContain(`Recorded ${s.key} as actioned (no PR)`);
  return { mr, comments: comments.length };
}

/**
 * Later ticks skip the card as PR-actioned: no run, MR POST, comment, or list
 * move. The worker's own move and comment are new board actions, so at least
 * one of these ticks re-evaluates the query and hits the actioned gate.
 */
async function assertSkippedAsActioned(s: Scenario, runs: number, comments: number) {
  const mrs = s.forge.mergeRequests.length;
  const moves = s.moves().length;
  const picks = countOccurrences(s.worker.logs, `picking up ${s.key}`);
  await s.worker.waitForOutput(
    new RegExp(`skipping ${s.key} \\(already actioned; no change since the PR\\)`),
    LOADED_WAIT_MS,
    "the PR-actioned skip",
  );
  await s.waitForTicks(QUIET_TICKS);
  expect(countOccurrences(s.worker.logs, `picking up ${s.key}`), s.detail()).toBe(picks);
  expect(s.worker.runRecords(s.key), s.detail()).toHaveLength(runs);
  expect(s.forge.mergeRequests, s.detail()).toHaveLength(mrs);
  expect(mergeRequestPosts(s.forge), s.detail()).toBe(mrs);
  expect(await s.tracker.listComments(s.key), s.detail()).toHaveLength(comments);
  expect(s.moves(), s.detail()).toHaveLength(moves);
}

/** Nothing unexpected, nothing left the machine, no credential anywhere. */
async function assertHygiene(s: Scenario) {
  expect(s.forge.unexpected, s.detail()).toEqual([]);
  expect(s.forge.authFailures, s.detail()).toEqual([]);
  expect(s.tracker.unexpectedRequests, s.detail()).toEqual([]);
  expect(
    s.tracker.requests.filter((request) => !request.credentialsMatched),
    s.detail(),
  ).toEqual([]);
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
  "worker opens one GitLab MR for a polled Trello card, moves it to Review, and skips it as PR-actioned",
  async () => {
    await withScenario(
      (tracker) => tracker.statuses.pr,
      async (s) => {
        const { tracker, worker: w, forge: f, key } = s;
        const review = tracker.statuses.pr;

        // 1. Pickup opens exactly one MR and moves the card to the review list.
        const { mr, comments } = await pickUp(s);
        expect(s.moves(), s.detail()).toEqual([tracker.statuses.inProgress, review]);
        expect(await tracker.getStatus(key), s.detail()).toBe(review);
        expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
          verified: 1,
          pending: 0,
          transitioned: 1,
          transition_status: review,
        });

        // 2. Later ticks skip it as PR-actioned, although the worker's own
        // move and comment changed the board actions feed.
        await assertSkippedAsActioned(s, 1, comments);

        // 3. A human edit (a new board action, bumps `dateLastActivity`)
        // re-arms it exactly once. The card stays in the review list, which
        // the query still matches.
        const cursorBefore = tracker.newestActionId();
        await tracker.updateTicket(key, {
          body: `${BODY} Also keep the export name.\n\n${s.marker}\n`,
        });
        expect(tracker.newestActionId()).not.toBe(cursorBefore);
        await w.waitFor(
          "the edited card to run again",
          () =>
            w.runRecords(key).length >= 2 && countOccurrences(w.logs, `${key} completed`) >= 2
              ? true
              : undefined,
          LOADED_WAIT_MS,
        );
        // The re-run's own moves and comment are new board actions; the tick
        // that reads them must skip the card as PR-actioned again.
        await w.waitFor(
          "the PR-actioned skip after the re-run",
          () =>
            w.logs
              .slice(w.logs.lastIndexOf(`${key} completed`))
              .includes(`skipping ${key} (already actioned; no change since the PR)`)
              ? true
              : undefined,
          LOADED_WAIT_MS,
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
        expect(s.moves(), s.detail()).toEqual([
          tracker.statuses.inProgress,
          review,
          tracker.statuses.inProgress,
          review,
        ]);
        expect(await tracker.getStatus(key), s.detail()).toBe(review);
        expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
          verified: 1,
          transitioned: 1,
          transition_status: review,
        });
        expect(mergeRequestPosts(f), s.detail()).toBe(f.mergeRequests.length);

        // 4. Hygiene.
        await assertHygiene(s);
      },
    );
  },
  // Two agent runs with 1s polling; every wait is event-driven.
  420_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker keeps the MR and records a local actioned marker when the Trello board has no pr_status list",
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
        // Only the in-progress move happened; no list was created or picked
        // instead, and the card stays in the in-progress list.
        expect(s.moves(), s.detail()).toEqual([tracker.statuses.inProgress]);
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
  300_000,
);
