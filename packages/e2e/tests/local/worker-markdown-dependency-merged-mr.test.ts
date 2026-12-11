/**
 * Worker dependency gate on a Markdown `Depends on:` blocker the worker itself
 * implemented, with the repo on an offline GitLab forge (merged mode).
 *
 * How the worker learns the blocker's MR merged (read from the product):
 *
 * - The fleet executor runs `createTrackerDependencyGate`
 *   (packages/code/src/lib/workspace/tracker-dependency-gate.ts) before a
 *   polled task starts. `trackerBlockerFacts` (lib/dependencies/tracker-facts.ts)
 *   judges a blocker the worker ran by its local facts, not its tracker
 *   status: `readLocalDependencyFacts` (lib/dependencies/local-facts.ts) reads
 *   the blocker's latest run and its `agent_prs` row (state, close reason,
 *   `host_merged_at`). In merged mode (the default for a non-GitHub repo,
 *   `resolveDependencyMode`) an `open` row waits as `<key> PR #<n> not merged`.
 * - The gate's own code-host lookup (`createDependencyMergeStateResolver`)
 *   only asks GitHub. For GitLab, `GitLabReviewPollingAcquirer`
 *   (lib/acquirers/gitlab-review-polling.ts) polls every registered open MR
 *   (`GET merge_requests/:iid` via `GitLabReviewsClient.getPollingSnapshot`,
 *   which maps `merged_at`) on the worker poll interval. A `merged` or
 *   `closed` state calls `markAgentChangeRequestClosed`, which closes the
 *   `agent_prs` row with the reason and the host merge time; the gate reads
 *   that row on its next evaluation. dependency-hosts.ts states the same
 *   ("GitLab pollers record merges they see").
 *
 * So the fake forge only has to serve the MR as merged (or closed) on its
 * read route; nothing else drives the release. The dependent is re-checked
 * through a new file mtime, as in worker-markdown-dependencies.test.ts.
 *
 * The merge is a served state only: no branch moves in the bare repository,
 * so a released dependent that branched from the default branch still starts
 * from the fixture's original contents (the fake agent refuses anything else).
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeGitlabForge, FakeGitlabMergeRequest } from "../../helpers/fake-gitlab-forge";
import { checkedCommand } from "../../helpers/process";
import {
  agentPrs,
  redactSecrets,
  releaseAll,
  startForgeRemote,
  tokenResidue,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";

const POLL_INTERVAL_SECONDS = 1;
/** Gate re-checks of a held dependent observed before it is released. */
const QUIET_RECHECKS = 3;

/** Blocker whose MR merges, and its dependent. */
const MERGED_BLOCKER = "task-60";
const MERGED_DEPENDENT = "task-61";
/** Blocker whose MR is closed without merging, and its dependent. */
const CLOSED_BLOCKER = "task-62";
const CLOSED_DEPENDENT = "task-63";

/** The `worker queue --json` fields this suite reads (queued-work.ts `QueuedWorkItem`). */
interface QueueItem {
  kind: string;
  taskKey?: string;
  tracker?: string;
  dependsOn?: string[];
  dependencyMode?: string;
  dependencyState?: string;
  dependencyReason?: string;
}

/** The `agent_prs` columns the gate reads for a blocker. */
interface RegistryRow {
  task_key: string | null;
  provider: string;
  pr_number: number;
  state: string;
  close_reason: string | null;
  host_merged_at: number | null;
  merged_into: string | null;
}

class MarkdownForgeWorker extends WorkerFixture {
  readonly tasksDir: string;

  constructor(marker: string) {
    super({
      rootPrefix: "devintern-e2e-worker-markdown-dep-mr-",
      env: { E2E_EXPECT_DESCRIPTION_MARKER: marker },
      workspaceTomlExtra: [
        'task_query = "status=todo"',
        `poll_interval = ${POLL_INTERVAL_SECONDS}`,
      ].join("\n"),
    });
    this.tasksDir = join(this.root, "markdown-tasks");
    mkdirSync(this.tasksDir, { recursive: true });
    this.env.MARKDOWN_TASKS_DIR = this.tasksDir;
  }

  taskPath(key: string): string {
    return join(this.tasksDir, `${key}.md`);
  }

  /** `updated_at` of the dependent's gate verdict; advances on every gate evaluation. */
  gateCheckedAt(key: string): number | undefined {
    return this.query<{ updated_at: number }>(
      "SELECT updated_at FROM tracker_dependencies WHERE task_key = ?",
      [key],
    )[0]?.updated_at;
  }

  /** The blocker's PR registry row, as the gate reads it. */
  registryRow(key: string): RegistryRow | undefined {
    return this.query<RegistryRow>(
      `SELECT task_key, provider, pr_number, state, close_reason, host_merged_at, merged_into
         FROM agent_prs WHERE task_key = ? ORDER BY rowid DESC`,
      [key],
    )[0];
  }
}

function writeTask(worker: MarkdownForgeWorker, key: string, body: string[]): void {
  writeFileSync(
    worker.taskPath(key),
    ["---", "status: todo", "---", ...body, ""].join("\n"),
    "utf8",
  );
}

function setStatus(worker: MarkdownForgeWorker, key: string, status: string): void {
  const path = worker.taskPath(key);
  const content = readFileSync(path, "utf8").replace(/^status:.*$/m, `status: ${status}`);
  writeFileSync(path, content, "utf8");
}

function statusOf(worker: MarkdownForgeWorker, key: string): string | undefined {
  return /^status:\s*(.*)$/m.exec(readFileSync(worker.taskPath(key), "utf8"))?.[1]?.trim();
}

/** New mtime, so the held task is re-checked on the next tick, not after the waiting backoff. */
function touch(worker: MarkdownForgeWorker, key: string): void {
  const at = new Date(Date.now() + 5_000);
  utimesSync(worker.taskPath(key), at, at);
}

async function queueItems(worker: WorkerFixture): Promise<QueueItem[]> {
  const stdout = await checkedCommand(
    [
      process.execPath,
      cliPath,
      "worker",
      "queue",
      "--json",
      "--workspace",
      join(worker.workspaceDir, "workspace.toml"),
    ],
    worker.workspaceDir,
    worker.env,
  );
  return (JSON.parse(stdout) as { items: QueueItem[] }).items;
}

function trackerItem(items: readonly QueueItem[], key: string): QueueItem | undefined {
  return items.find((item) => item.kind === "tracker" && item.taskKey === key);
}

interface Scenario {
  worker: MarkdownForgeWorker;
  forge: FakeGitlabForge;
  secrets: string[];
  detail: (extra?: string) => string;
}

async function withScenario(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  const forgeToken = randomToken("E2EGITLAB");
  const secrets = [forgeToken];
  const marker = `E2E_DESCRIPTION_MARKER_${crypto.randomUUID()}`;
  const worker = new MarkdownForgeWorker(marker);
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    for (const blocker of [MERGED_BLOCKER, CLOSED_BLOCKER]) {
      writeTask(worker, blocker, [
        "# Expand the greeting",
        "",
        "Change the greeting to Hello, world! and run bun test.",
        "",
        marker,
      ]);
    }
    for (const [dependent, blocker] of [
      [MERGED_DEPENDENT, MERGED_BLOCKER],
      [CLOSED_DEPENDENT, CLOSED_BLOCKER],
    ] as const) {
      writeTask(worker, dependent, [
        "# Expand the greeting after the blocker",
        "",
        "Change the greeting to Hello, world! and run bun test.",
        "",
        `Depends on: ${blocker}`,
        "",
        marker,
      ]);
    }

    await worker.prepare();
    forge = await startForgeRemote(worker, {
      gitBin,
      sourceBranch: `feature/${MERGED_BLOCKER}`,
      token: forgeToken,
    });
    const f = forge;
    await body({
      worker,
      forge: f,
      secrets,
      detail: (extra = "") =>
        redactSecrets(
          [
            extra,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
            `forge auth failures: ${JSON.stringify(f.authFailures)}`,
            `forge mutations: ${JSON.stringify(f.mutations())}`,
            `merge requests: ${JSON.stringify(f.mergeRequests.map((mr) => ({ ...mr, description: mr.description.length })))}`,
            `runs: ${JSON.stringify(worker.runRecords())}`,
            `agent_prs: ${JSON.stringify([MERGED_BLOCKER, CLOSED_BLOCKER].map((key) => worker.registryRow(key)))}`,
            `statuses: ${JSON.stringify(
              [MERGED_BLOCKER, MERGED_DEPENDENT, CLOSED_BLOCKER, CLOSED_DEPENDENT].map((key) => [
                key,
                statusOf(worker, key),
              ]),
            )}`,
            worker.tail(),
          ]
            .filter(Boolean)
            .join("\n"),
          secrets,
        ),
    });
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker.dispose()],
        ["fake GitLab forge", () => forge?.stop()],
      ],
      failure,
      secrets,
    );
  }
  if (failure) throw failure;
}

/** Poll `worker queue --json` until `probe` accepts the task's tracker item. */
async function waitForQueue(
  s: Scenario,
  label: string,
  key: string,
  probe: (item: QueueItem | undefined) => boolean,
  timeoutMs = 30_000,
): Promise<QueueItem | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last: QueueItem[] = [];
  for (;;) {
    if (s.worker.exitStatus !== undefined) {
      throw new Error(`worker exited while waiting for ${label}\n${s.detail()}`);
    }
    last = await queueItems(s.worker);
    const item = trackerItem(last, key);
    if (probe(item)) return item;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${label}; queue: ${JSON.stringify(last)}\n${s.detail()}`,
      );
    }
    await Bun.sleep(250);
  }
}

/** Wait for the blocker's single run to succeed with one opened MR against the default branch. */
async function waitForBlockerMr(s: Scenario, key: string): Promise<FakeGitlabMergeRequest> {
  const { worker: w, forge: f } = s;
  const branch = `feature/${key}`;
  const runs = await w.waitFor(
    `${key}'s run to settle`,
    () => {
      const records = w.runRecords(key);
      return records.length > 0 && records.every((record) => record.status !== "in_progress")
        ? records
        : undefined;
    },
    90_000,
  );
  const mrs = f.mergeRequests.filter((entry) => entry.sourceBranch === branch);
  const detail = s.detail();
  expect(
    runs.map((run) => run.status),
    detail,
  ).toEqual(["succeeded"]);
  expect(mrs, detail).toHaveLength(1);
  const mr = mrs[0]!;
  expect(mr.state, detail).toBe("opened");
  expect(mr.targetBranch, detail).toBe(w.baseBranch);
  expect(runs[0]?.pr_url, detail).toBe(mr.webUrl);
  expect(w.registryRow(key), detail).toMatchObject({
    task_key: key,
    provider: "gitlab",
    pr_number: mr.iid,
    state: "open",
  });
  return mr;
}

/**
 * The dependent stays held for {@link QUIET_RECHECKS} more gate evaluations
 * with `reason`: no run, no pushed branch, no MR, file still `todo`. Each
 * evaluation is forced with {@link touch}, so the wait does not depend on how
 * far the waiting backoff has advanced.
 */
async function assertHeld(
  s: Scenario,
  key: string,
  state: "waiting" | "blocked",
  reason: string,
): Promise<void> {
  const { worker: w } = s;
  await waitForQueue(
    s,
    `${key} ${state}: ${reason}`,
    key,
    (item) => item?.dependencyState === state && item.dependencyReason === reason,
  );
  for (let recheck = 1; recheck <= QUIET_RECHECKS; recheck++) {
    const seen = w.gateCheckedAt(key) ?? 0;
    touch(w, key);
    await w.waitFor(
      `gate re-check ${recheck}/${QUIET_RECHECKS} of ${key}`,
      () => ((w.gateCheckedAt(key) ?? 0) > seen ? true : undefined),
      30_000,
    );
  }
  const item = trackerItem(await queueItems(w), key);
  const branches = await w.remoteBranches();
  const detail = s.detail(
    `queue item: ${JSON.stringify(item)}; branches: ${JSON.stringify(branches)}`,
  );
  expect(item, detail).toMatchObject({
    tracker: "markdown",
    dependsOn: [key === MERGED_DEPENDENT ? MERGED_BLOCKER : CLOSED_BLOCKER],
    dependencyMode: "merged",
    dependencyState: state,
    dependencyReason: reason,
  });
  expect(w.runRecords(key), detail).toEqual([]);
  expect(branches, detail).not.toContain(`feature/${key}`);
  expect(
    s.forge.mergeRequests.filter((entry) => entry.sourceBranch === `feature/${key}`),
    detail,
  ).toEqual([]);
  expect(statusOf(w, key), detail).toBe("todo");
}

/**
 * Wait for exactly one settled, successful run of the dependent with one MR
 * against the default branch, then prove a few more ticks leave it alone.
 */
async function assertRunsOnce(s: Scenario, key: string): Promise<FakeGitlabMergeRequest> {
  const { worker: w, forge: f } = s;
  const branch = `feature/${key}`;
  await w.waitFor(
    `${key}'s run to settle`,
    () => {
      const records = w.runRecords(key);
      return records.length > 0 && records.every((record) => record.status !== "in_progress")
        ? records
        : undefined;
    },
    90_000,
  );
  await w.waitForOutput(
    new RegExp(`\\[poll:markdown\\] ${key} completed`),
    10_000,
    `${key} completion log`,
  );
  const quietUntil = Date.now() + 3 * POLL_INTERVAL_SECONDS * 1_000;
  await w.waitFor(
    `${key} quiet window`,
    () => (Date.now() >= quietUntil ? true : undefined),
    10_000,
  );
  const runs = w.runRecords(key);
  const mrs = f.mergeRequests.filter((entry) => entry.sourceBranch === branch);
  const detail = s.detail();
  expect(
    runs.map((run) => run.status),
    detail,
  ).toEqual(["succeeded"]);
  expect(runs[0]?.branch, detail).toBe(branch);
  expect(mrs, detail).toHaveLength(1);
  expect(mrs[0]?.targetBranch, detail).toBe(w.baseBranch);
  expect(statusOf(w, key), detail).not.toBe("todo");
  expect(await w.branchFile(branch, "src/greeting.ts"), detail).toBe(
    'export const greeting = "Hello, world!";',
  );
  return mrs[0]!;
}

async function revParse(w: WorkerFixture, ref: string): Promise<string> {
  return (
    await checkedCommand(["git", "--git-dir", w.remote, "rev-parse", ref], w.root, w.env)
  ).trim();
}

async function isAncestor(
  w: WorkerFixture,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const proc = Bun.spawn(
    ["git", "--git-dir", w.remote, "merge-base", "--is-ancestor", ancestor, descendant],
    { cwd: w.root, env: w.env, stdout: "ignore", stderr: "ignore" },
  );
  return (await proc.exited) === 0;
}

test.skipIf(!existsSync(cliPath))(
  "Markdown Depends-on blocker the worker implemented holds its dependent until the blocker's GitLab MR merges",
  async () => {
    await withScenario(async (s) => {
      const { worker: w, forge: f } = s;
      const baseTip = await revParse(w, `refs/heads/${w.baseBranch}`);

      w.start();
      await w.waitForReady();
      await w.waitForOutput(
        /🔎 Polling markdown every 1s \(query: status=todo\)/,
        20_000,
        "markdown polling startup",
      );
      await w.waitForOutput(
        /🔎 Polling reviews on \d+ registered GitLab MR\(s\) every 1s/,
        20_000,
        "GitLab MR poller startup",
      );

      // 1. Both blockers run and each opens one MR; the dependents never run.
      const mergedMr = await waitForBlockerMr(s, MERGED_BLOCKER);
      const closedMr = await waitForBlockerMr(s, CLOSED_BLOCKER);
      // After opening the MR the Markdown run itself writes `status: Done`
      // to each blocker file.
      await w.waitFor("blocker files to say Done", () =>
        statusOf(w, MERGED_BLOCKER) === "Done" && statusOf(w, CLOSED_BLOCKER) === "Done"
          ? true
          : undefined,
      );

      // 2. The tracker says done (the worker's own write, then a user's), but
      // the blocker's MR is still open: in merged mode the dependent waits on
      // the MR, not on the tracker status.
      setStatus(w, MERGED_BLOCKER, "done");
      touch(w, MERGED_DEPENDENT);
      await assertHeld(
        s,
        MERGED_DEPENDENT,
        "waiting",
        `${MERGED_BLOCKER} PR #${mergedMr.iid} not merged`,
      );
      await assertHeld(
        s,
        CLOSED_DEPENDENT,
        "waiting",
        `${CLOSED_BLOCKER} PR #${closedMr.iid} not merged`,
      );

      // 3. The MR merges on GitLab. The MR poller records the merge in the
      // registry, and the next gate evaluation releases the dependent.
      const mergedAt = "2026-12-03T12:00:00.000Z";
      f.mergeMergeRequest(mergedMr.iid, mergedAt);
      await w.waitForOutput(
        new RegExp(`fixture/repo!${mergedMr.iid} is merged; unwatching`),
        30_000,
        "the MR poller to observe the merge",
      );
      await w.waitFor("the merge in agent_prs", () =>
        w.registryRow(MERGED_BLOCKER)?.state === "closed" ? true : undefined,
      );
      expect(w.registryRow(MERGED_BLOCKER), s.detail()).toMatchObject({
        state: "closed",
        close_reason: "merged",
        host_merged_at: Date.parse(mergedAt),
        merged_into: w.baseBranch,
      });
      touch(w, MERGED_DEPENDENT);
      const dependentMr = await assertRunsOnce(s, MERGED_DEPENDENT);
      const dependentBranch = dependentMr.sourceBranch;
      let detail = s.detail();
      // Merged mode: the dependent branches from and targets the default
      // branch, not the blocker's branch. The fake merge moved no branch.
      expect(dependentMr.targetBranch, detail).toBe(w.baseBranch);
      expect(await revParse(w, `refs/heads/${w.baseBranch}`), detail).toBe(baseTip);
      expect(await isAncestor(w, baseTip, `refs/heads/${dependentBranch}`), detail).toBe(true);
      expect(
        await isAncestor(
          w,
          `refs/heads/feature/${MERGED_BLOCKER}`,
          `refs/heads/${dependentBranch}`,
        ),
        detail,
      ).toBe(false);
      // The closed blocker's dependent is still held while this one runs.
      expect(w.runRecords(CLOSED_DEPENDENT), detail).toEqual([]);

      // 4. The other blocker's MR is closed without merging while its file is
      // not done: the dependent is blocked and never runs. Marking the blocker
      // done then releases it (docs/code/worker.md, Ticket dependencies: "A
      // blocker whose ... PR was closed without merging, keeps the ticket
      // blocked. Marking the blocker done in the tracker ... releases the
      // ticket"). The file is moved off the worker's own `Done` first; see
      // the coverage file for what happens without that edit.
      setStatus(w, CLOSED_BLOCKER, "in-review");
      f.closeMergeRequest(closedMr.iid);
      await w.waitForOutput(
        new RegExp(`fixture/repo!${closedMr.iid} is closed; unwatching`),
        30_000,
        "the MR poller to observe the close",
      );
      expect(w.registryRow(CLOSED_BLOCKER), s.detail()).toMatchObject({
        state: "closed",
        close_reason: "closed",
        host_merged_at: null,
      });
      touch(w, CLOSED_DEPENDENT);
      await assertHeld(
        s,
        CLOSED_DEPENDENT,
        "blocked",
        `${CLOSED_BLOCKER} PR #${closedMr.iid} closed without merging`,
      );
      setStatus(w, CLOSED_BLOCKER, "done");
      touch(w, CLOSED_DEPENDENT);
      await assertRunsOnce(s, CLOSED_DEPENDENT);

      // 5. Hygiene: one implementation run per task that ran, no MR merged or
      // closed by the worker, nothing unserved, no credential anywhere.
      detail = s.detail();
      expect(w.agentInvocations(), detail).toEqual([
        { mode: "implement" },
        { mode: "implement" },
        { mode: "implement" },
        { mode: "implement" },
      ]);
      expect(
        f.mutations().filter((request) => !request.path.endsWith("/merge_requests")),
        detail,
      ).toEqual([]);
      expect(f.mergeRequests, detail).toHaveLength(4);
      expect(f.unexpected, detail).toEqual([]);
      expect(f.authFailures, detail).toEqual([]);
      expect(
        agentPrs(w.dbPath).map((row) => row.branch),
        detail,
      ).toEqual(
        expect.arrayContaining([
          `feature/${MERGED_BLOCKER}`,
          `feature/${CLOSED_BLOCKER}`,
          dependentBranch,
          `feature/${CLOSED_DEPENDENT}`,
        ]),
      );
      const posted = f.mergeRequests.flatMap((entry) => [entry.title, entry.description]);
      expect(tokenResidue(w, s.secrets, posted), "credential residue").toEqual([]);
      expect(w.running, detail).toBe(true);
    });
  },
  240_000,
);
