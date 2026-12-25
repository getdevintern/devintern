/**
 * Worker GitLab Issues polling through an offline GitLab forge: the PR path.
 *
 * `worker-gitlab-issues-dependencies.test.ts` polls on a bare remote, so no MR
 * is ever opened. Here the repo remote is a loopback GitLab project, so the
 * real `GitLabMRClient` opens an MR. After the MR, `applyActionedTransition`
 * moves the issue to the project's `prStatus` label through
 * `GitLabTaskTrackerClient.transitionStatus` (label catalog read, then
 * `add_labels` / `remove_labels` over `GITLAB_STATUS_LABELS`) and records the
 * PR-created actioned marker, and later ticks skip the issue until it changes.
 *
 * - The first test serves tracker and forge from one origin
 *   (`helpers/gitlab-instance-front.ts`) with no `GITLAB_CODE_HOST_TOKEN`, so
 *   the MR is opened with the reused tracker `GITLAB_TOKEN`.
 * - The second configures a `prStatus` label the project does not define;
 *   the transition fails and degrades to the local actioned marker.
 * - The third points the tracker and the forge at different instances: the
 *   tracker token must not be reused, the run reports the configuration
 *   error, and the forge never sees it. With `GITLAB_CODE_HOST_TOKEN` set the
 *   MR then opens with that token.
 *
 * Every server is a loopback fake owned by the test, and a refusing recording
 * proxy proves nothing else was contacted.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { GitlabInstanceFront } from "../../helpers/gitlab-instance-front";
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
import { FakeGitLabIssues } from "../../providers/fake-gitlab-issues";

const SOURCE = "gitlab";
const STATUS = { todo: "e2e-todo", inProgress: "e2e-in-progress", review: "e2e-review" } as const;
/** A status label the project does not define. */
const MISSING_PR_STATUS = "e2e-missing-review";
/** A non-status label that must survive every transition. */
const KEEP = "e2e-keep";
const QUIET_TICKS = 3;
const BODY = "# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.";
const TOKEN_SCOPE_ERROR =
  "Set GITLAB_CODE_HOST_TOKEN; the tracker token is reused only when both instance URLs match.";

interface Scenario {
  tracker: FakeGitLabIssues;
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  /** Front serving tracker and forge from one origin (same-instance mode only). */
  front?: GitlabInstanceFront;
  proxy: RecordingProxy;
  iid: number;
  key: string;
  branch: string;
  marker: string;
  secrets: string[];
  /** The forge's expected `PRIVATE-TOKEN` (the tracker token in same-instance mode). */
  forgeToken: string;
  /** Forge-side URL as the worker sees it (front-rewritten in same-instance mode). */
  seen: (url: string) => string;
  waitForTicks: (ticks: number) => Promise<void>;
  detail: () => string;
}

interface ScenarioOptions {
  prStatus: string;
  /** `same`: one origin, tracker token reused. `split`: separate instances. */
  instance: "same" | "split";
}

async function withScenario(
  options: ScenarioOptions,
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  const marker = `E2EPRPOLL${crypto.randomUUID().replace(/-/g, "").toUpperCase()}`;
  const tracker = new FakeGitLabIssues({
    labels: [STATUS.todo, STATUS.inProgress, STATUS.review, KEEP],
  });
  const forgeToken = options.instance === "same" ? tracker.token : randomToken("E2EGITLAB");
  const secrets = [...new Set([tracker.token, forgeToken])];
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let front: GitlabInstanceFront | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    worker = new WorkerFixture({
      tracker: "gitlab",
      rootPrefix: "devintern-e2e-worker-gitlab-issues-pr-",
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [
        `task_query = ${JSON.stringify(`is:open ${marker}`)}`,
        "poll_interval = 1",
      ].join("\n"),
      env: {
        ...tracker.environment(),
        // The missing label is a configured status the project lacks, so only
        // the project's label catalog makes it unappliable.
        GITLAB_STATUS_LABELS: [
          STATUS.todo,
          STATUS.inProgress,
          STATUS.review,
          MISSING_PR_STATUS,
        ].join(","),
        ...proxyEnvironment(proxy.url),
      },
    });
    const w = worker;
    const { iid, key } = tracker.createIssue({
      title: "Expand the greeting",
      description: `${BODY}\n\n${marker}\n`,
      labels: [STATUS.todo, KEEP],
    });
    const branch = `feature/${key.toLowerCase()}`;

    await w.prepare();
    const settingsDir = join(w.seed, ".devintern-code");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, "settings.json"),
      `${JSON.stringify(
        buildTrackerSettings("gitlab", tracker.projectPath, {
          todoStatus: STATUS.todo,
          inProgressStatus: STATUS.inProgress,
          prStatus: options.prStatus,
        }),
        null,
        2,
      )}\n`,
    );
    const seedGit = (...args: string[]) => checkedCommand(["git", ...args], w.seed, w.env);
    await seedGit("add", "-f", ".devintern-code/settings.json");
    await seedGit("commit", "-m", "Configure GitLab status labels");
    await seedGit("push");

    forge = await startForgeRemote(w, {
      gitBin,
      sourceBranch: branch,
      token: forgeToken,
      codeHostToken: false,
      instanceUrl:
        options.instance === "same"
          ? (started) => {
              front = new GitlabInstanceFront({
                issuesUrl: tracker.baseUrl,
                forgeUrl: started.baseUrl,
                trackerProjectPath: tracker.projectPath,
              });
              return front.baseUrl;
            }
          : undefined,
    });
    if (front) w.env.GITLAB_BASE_URL = front.baseUrl;
    const f = forge;
    const p = proxy;
    const fr = front;
    await body({
      tracker,
      worker: w,
      forge: f,
      front: fr,
      proxy: p,
      iid,
      key,
      branch,
      marker,
      secrets,
      forgeToken,
      seen: (url) => fr?.rewrite(url) ?? url,
      waitForTicks: (ticks) =>
        waitForPollTicks(
          w,
          () => tracker.searchRequests(),
          (request) => request.params.search === marker && !request.params.updated_after,
          ticks,
        ),
      detail: () =>
        redactSecrets(
          [
            `forge requests: ${JSON.stringify(f.requests)}`,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
            `forge auth failures: ${JSON.stringify(f.authFailures)}`,
            `merge requests: ${JSON.stringify(f.mergeRequests.map((mr) => ({ ...mr, description: mr.description.length })))}`,
            `tracker requests: ${JSON.stringify(tracker.requests().slice(-30))}`,
            `tracker unexpected: ${JSON.stringify(tracker.unexpectedRequests)}`,
            `labels: ${JSON.stringify(tracker.labelsOf(iid))}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `actioned: ${JSON.stringify(w.actionedTask(SOURCE, key))}`,
            `proxy: ${JSON.stringify(p.requests())}`,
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
        ["GitLab instance front", () => front?.stop()],
        ["fake GitLab forge", () => forge?.stop()],
        ["fake GitLab Issues server", () => tracker.cleanup()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      secrets,
    );
  }
  if (failure) throw failure;
}

function sortedLabels(tracker: FakeGitLabIssues, iid: number): string[] {
  return tracker.labelsOf(iid).sort();
}

/** Label writes (`PUT …/issues/:iid`) the tracker fake answered. */
function labelWrites(s: Scenario): number {
  return s.tracker
    .writesTo(s.iid)
    .filter((request) => request.method === "PUT" && request.path.endsWith(`/issues/${s.iid}`))
    .length;
}

function summaryNotes(s: Scenario) {
  return s.tracker
    .notesOf(s.iid)
    .filter((note) => note.body.includes(IMPLEMENTATION_COMMENT_MARKER));
}

/** Wait for the first polled run to complete with exactly one MR. */
async function pickUp(s: Scenario) {
  const { forge: f, worker: w } = s;
  await w.waitForOutput(
    new RegExp(`\\[poll:gitlab\\] ${s.key} completed`),
    90_000,
    "the polled issue to complete",
  );
  expect(f.mergeRequests, s.detail()).toHaveLength(1);
  const mr = f.mergeRequests[0]!;
  const webUrl = s.seen(mr.webUrl);
  expect(mr.sourceBranch, s.detail()).toBe(s.branch);
  expect(mr.targetBranch, s.detail()).toBe(w.baseBranch);
  expect(mr.title, s.detail()).toContain(s.key);
  // The issue lives in another project, so merging must not close it.
  expect(mr.description, s.detail()).not.toContain("Closes");
  expect(mergeRequestPosts(f), s.detail()).toBe(1);
  expect(w.logs, s.detail()).toContain(`Merge request created: ${webUrl}`);
  expect(await w.branchFile(s.branch, "src/greeting.ts"), s.detail()).toContain("Hello, world!");
  const runs = w.runRecords(s.key);
  expect(
    runs.map((run) => run.status),
    s.detail(),
  ).toEqual(["succeeded"]);
  expect(runs[0]?.pr_url, s.detail()).toBe(webUrl);
  expect(agentPrs(w.dbPath), s.detail()).toEqual([
    { provider: "gitlab", web_url: webUrl, branch: s.branch },
  ]);
  expect(summaryNotes(s), s.detail()).toHaveLength(1);
  const linkNotes = s.tracker.notesOf(s.iid).filter((note) => note.body.includes("linked by"));
  expect(linkNotes, s.detail()).toHaveLength(1);
  expect(w.logs, s.detail()).toContain(`Recorded ${s.key} as actioned`);
  expect(w.logs, s.detail()).not.toContain(`Recorded ${s.key} as actioned (no PR)`);
  return { mr, webUrl };
}

/** Later ticks skip the issue as PR-actioned: no run, MR POST, note, or label write. */
async function assertSkippedAsActioned(s: Scenario, runs: number) {
  const mrs = s.forge.mergeRequests.length;
  const picks = countOccurrences(s.worker.logs, `picking up ${s.key}`);
  const notes = s.tracker.notesOf(s.iid).length;
  const writes = labelWrites(s);
  await s.waitForTicks(QUIET_TICKS);
  expect(s.worker.logs, s.detail()).toContain(
    `skipping ${s.key} (already actioned; no change since the PR)`,
  );
  expect(countOccurrences(s.worker.logs, `picking up ${s.key}`), s.detail()).toBe(picks);
  expect(s.worker.runRecords(s.key), s.detail()).toHaveLength(runs);
  expect(s.forge.mergeRequests, s.detail()).toHaveLength(mrs);
  expect(mergeRequestPosts(s.forge), s.detail()).toBe(mrs);
  expect(s.tracker.notesOf(s.iid), s.detail()).toHaveLength(notes);
  expect(labelWrites(s), s.detail()).toBe(writes);
}

/** Nothing unexpected, nothing left the machine, no credential anywhere. */
function assertHygiene(s: Scenario) {
  expect(s.forge.unexpected, s.detail()).toEqual([]);
  expect(s.forge.authFailures, s.detail()).toEqual([]);
  expect(s.tracker.unexpectedRequests, s.detail()).toEqual([]);
  expect(
    s.tracker.requests().filter((request) => request.status === 401),
    s.detail(),
  ).toEqual([]);
  expect(s.proxy.requests(), s.detail()).toEqual([]);
  const posted = [
    ...s.tracker.notesOf(s.iid).map((note) => note.body),
    ...s.forge.mergeRequests.flatMap((entry) => [entry.title, entry.description]),
    ...s.forge.notes,
  ];
  expect(tokenResidue(s.worker, s.secrets, posted), "credential residue").toEqual([]);
  expect(s.worker.running, s.detail()).toBe(true);
}

test.skipIf(!existsSync(cliPath))(
  "worker opens one GitLab MR for a polled GitLab issue with the reused tracker token, moves it to the review label, and skips it as PR-actioned",
  async () => {
    await withScenario({ prStatus: STATUS.review, instance: "same" }, async (s) => {
      const { tracker, worker: w, forge: f, front, iid, key } = s;
      expect(w.env.GITLAB_CODE_HOST_TOKEN).toBeUndefined();
      expect(w.env.GITLAB_CODE_HOST_URL).toBe(w.env.GITLAB_BASE_URL);
      w.start();
      await w.waitForReady();

      // 1. One MR, opened with the tracker token through the shared origin.
      const { mr } = await pickUp(s);
      expect(mr.description, s.detail()).toContain(
        `## Why\n\nTask ${tracker.projectPath}#${iid}: `,
      );
      expect(
        front?.requests.some((r) => r.target === "forge" && r.path.endsWith("/merge_requests")),
        s.detail(),
      ).toBe(true);
      expect(
        front?.requests.some((r) => r.target === "issues" && r.method === "PUT"),
        s.detail(),
      ).toBe(true);
      expect(sortedLabels(tracker, iid), s.detail()).toEqual([KEEP, STATUS.review].sort());
      expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
        verified: 1,
        pending: 0,
        transitioned: 1,
        transition_status: STATUS.review,
      });

      // 2. Later ticks skip it as PR-actioned.
      await assertSkippedAsActioned(s, 1);

      // 3. A bare `updated_at` bump is not a change: the gate compares the
      // issue's fields, so it stays skipped.
      tracker.touch(iid);
      await assertSkippedAsActioned(s, 1);

      // 4. A human edit (newer `updated_at` and description) re-arms it once.
      const stampBefore = tracker.issue(iid).updated_at;
      tracker.editIssue(iid, {
        description: `${BODY} Also keep the export name.\n\n${s.marker}\n`,
      });
      expect(tracker.issue(iid).updated_at).not.toBe(stampBefore);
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
      // unchanged (the re-run's MR count is unconfirmed intent, as for the
      // sibling trackers).
      const sources = f.mergeRequests.map((entry) => entry.sourceBranch);
      expect(new Set(sources).size, s.detail()).toBe(sources.length);
      expect(f.mergeRequests[0], s.detail()).toEqual(mr);
      expect(mergeRequestPosts(f), s.detail()).toBe(f.mergeRequests.length);
      expect(sortedLabels(tracker, iid), s.detail()).toEqual([KEEP, STATUS.review].sort());
      expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
        verified: 1,
        transitioned: 1,
        transition_status: STATUS.review,
      });
      expect(w.logs.slice(w.logs.lastIndexOf(`${key} completed`)), s.detail()).toContain(
        `skipping ${key} (already actioned; no change since the PR)`,
      );

      // 5. Hygiene.
      assertHygiene(s);
    });
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker keeps the MR and records a local actioned marker when the GitLab project has no pr_status label",
  async () => {
    await withScenario({ prStatus: MISSING_PR_STATUS, instance: "same" }, async (s) => {
      const { tracker, worker: w, iid, key } = s;
      w.start();
      await w.waitForReady();
      await pickUp(s);
      expect(w.logs, s.detail()).toContain(`Failed to transition ${key} to '${MISSING_PR_STATUS}'`);
      expect(w.logs, s.detail()).toContain(
        "PR was created; recording the ticket as actioned locally instead.",
      );
      // Only the in-progress swap happened; the issue keeps that label.
      expect(sortedLabels(tracker, iid), s.detail()).toEqual([KEEP, STATUS.inProgress].sort());
      expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
        verified: 1,
        pending: 0,
        transitioned: 0,
        transition_status: null,
      });

      await assertSkippedAsActioned(s, 1);
      expect(s.forge.mergeRequests, s.detail()).toHaveLength(1);
      assertHygiene(s);
    });
  },
  120_000,
);

test.skipIf(!existsSync(cliPath))(
  "worker does not reuse the GitLab tracker token for a different code-host instance, then opens the MR with GITLAB_CODE_HOST_TOKEN",
  async () => {
    await withScenario({ prStatus: STATUS.review, instance: "split" }, async (s) => {
      const { tracker, worker: w, forge: f, iid, key } = s;
      expect(w.env.GITLAB_CODE_HOST_TOKEN).toBeUndefined();
      expect(w.env.GITLAB_CODE_HOST_URL).not.toBe(w.env.GITLAB_BASE_URL);
      w.start();
      await w.waitForReady();
      await w.waitForOutput(
        new RegExp(`\\[poll:gitlab\\] ${key} failed: pushed but PR creation failed`),
        90_000,
        "the polled issue to fail PR creation",
      );

      // 1. The branch is pushed, but no MR: the configuration error is the
      // run's outcome and is logged, and the forge saw no request at all.
      expect(await w.branchFile(s.branch, "src/greeting.ts"), s.detail()).toContain(
        "Hello, world!",
      );
      const [failed] = w.runRecords(key);
      expect(failed?.status, s.detail()).toBe("failed");
      expect(failed?.pr_url, s.detail()).toBeNull();
      expect(failed?.outcome_reason, s.detail()).toContain(TOKEN_SCOPE_ERROR);
      expect(w.logs, s.detail()).toContain(`PR creation failed: GitLab code-host client`);
      expect(w.logs, s.detail()).toContain(TOKEN_SCOPE_ERROR);
      expect(f.requests, s.detail()).toEqual([]);
      expect(f.mergeRequests, s.detail()).toEqual([]);
      expect(agentPrs(w.dbPath), s.detail()).toEqual([]);
      // No MR, so no post-PR transition: the no-PR marker stops re-runs.
      expect(sortedLabels(tracker, iid), s.detail()).toEqual([KEEP, STATUS.inProgress].sort());
      expect(w.logs, s.detail()).toContain(`Recorded ${key} as actioned (no PR)`);
      expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
        transitioned: 0,
        transition_status: null,
      });
      await assertSkippedAsActioned(s, 1);
      expect(f.requests, s.detail()).toEqual([]);

      // 2. With GITLAB_CODE_HOST_TOKEN set and the issue edited, the MR opens
      // with that token. Every forge route checks PRIVATE-TOKEN, so a tracker
      // token would show up as an auth failure.
      await w.stop();
      w.env.GITLAB_CODE_HOST_TOKEN = s.forgeToken;
      tracker.editIssue(iid, {
        description: `${BODY} Also keep the export name.\n\n${s.marker}\n`,
      });
      w.start();
      await w.waitForReady();
      await w.waitForOutput(
        new RegExp(`\\[poll:gitlab\\] ${key} completed`),
        90_000,
        "the edited issue to complete",
      );
      expect(f.mergeRequests, s.detail()).toHaveLength(1);
      const mr = f.mergeRequests[0]!;
      expect(mergeRequestPosts(f), s.detail()).toBe(1);
      expect(f.authFailures, s.detail()).toEqual([]);
      expect(w.logs, s.detail()).toContain(`Merge request created: ${mr.webUrl}`);
      expect(
        w.runRecords(key).map((run) => run.status),
        s.detail(),
      ).toEqual(["failed", "succeeded"]);
      expect(w.runRecords(key)[1]?.pr_url, s.detail()).toBe(mr.webUrl);
      expect(agentPrs(w.dbPath), s.detail()).toEqual([
        { provider: "gitlab", web_url: mr.webUrl, branch: mr.sourceBranch },
      ]);
      expect(sortedLabels(tracker, iid), s.detail()).toEqual([KEEP, STATUS.review].sort());
      expect(actionedMarker(w, SOURCE, key), s.detail()).toMatchObject({
        verified: 1,
        transitioned: 1,
        transition_status: STATUS.review,
      });
      await assertSkippedAsActioned(s, 2);
      assertHygiene(s);
    });
  },
  180_000,
);
