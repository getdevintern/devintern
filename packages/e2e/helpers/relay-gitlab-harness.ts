/**
 * Shared fixture for the offline relay v2 GitLab worker tests
 * (`tests/local/worker-relay-gitlab-*.test.ts`).
 *
 * A real `devintern worker` long-polls a loopback {@link FakeRelay} and talks
 * to a loopback {@link FakeGitlabForge} behind {@link GitlabForgeProxy}. Git
 * fetch/push is rewritten onto a local bare repository, and `poll_interval`
 * is far longer than any test, so only a relay envelope can start a job.
 */

import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { FakeGitlabForge } from "./fake-gitlab-forge";
import type { FakeGitlabCiFailure, FakeGitlabReviewDiscussion } from "./fake-gitlab-forge";
import { FakeRelay } from "./fake-relay";
import type { FakeRelayCodeHostIdentity } from "./fake-relay";
import { GitlabForgeProxy } from "./gitlab-forge-proxy";
import { installGitlabGitRewrite, registerGitlabMergeRequest } from "./gitlab-worker-follow-up";
import { checkedCommand } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { relayStatePath, writeRelayState } from "./relay-state";
import { WorkerFixture } from "./worker";

export const PROJECT_PATH = "fixture/repo";
export const AGENT_BRANCH = "devintern/e2e-1-greeting";
const REVIEWER_ID = 42;
/** GitLab Developer access, the poller's minimum for an unassigned reviewer. */
const DEVELOPER_ACCESS = 30;
/** Far longer than the test: the GitLab poll timer can never fire during it. */
const POLL_INTERVAL_SECONDS = 3600;
/**
 * The registry row predates the forge's fixed discussion timestamp
 * (2026-01-01); the poller ignores notes older than the MR's registration.
 */
const REGISTERED_AT = Date.parse("2025-12-01T00:00:00.000Z");
/** Upper bound from publish to agent start; the poll timer is an hour. */
export const RELAY_START_BOUND_MS = 30_000;
export const JOB_TIMEOUT_MS = 120_000;
const WORLD_GREETING = 'export const greeting = "Hello, world!";\n';
const BRANCH_GREETING = 'export const greeting = "Hello, branch!";\n';
const BASE_GREETING = 'export const greeting = "Hello, base!";\n';
export const MERGED_GREETING = 'export const greeting = "Hello, merged!";\n';
export const FEEDBACK_SOURCE = "gitlab:registered-mr-feedback";
const CI_GREETING = 'export const greeting = "Hello, CI!";\n';
const PIPELINE_ID = 3001;
export const JOB_ID = 4001;

export interface Harness {
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  proxy: GitlabForgeProxy;
  relay: FakeRelay;
  gitBin: string;
  gitLog: string;
  codeHost: FakeRelayCodeHostIdentity;
  /** Refuses and records any HTTP(S) the worker sends to a non-loopback host. */
  egress: RecordingProxy;
  secrets: string[];
}

interface RelayHarnessScenario {
  review?: Omit<FakeGitlabReviewDiscussion, "reviewer">;
  conflict?: boolean;
  /** A failed pipeline served for the agent branch's seeded head. */
  ci?: Omit<FakeGitlabCiFailure, "sha">;
  /** Extra worker environment, built from the fixture root before the worker starts. */
  env?: (workerRoot: string) => Record<string, string>;
}

/** Everything a test created, released in `finally` even after a failure. */
export interface Owned {
  worker?: WorkerFixture;
  forge?: FakeGitlabForge;
  proxy?: GitlabForgeProxy;
  relay?: FakeRelay;
  egress?: RecordingProxy;
}

function redact(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    redacted = redacted.split(secret).join("[redacted]");
    redacted = redacted.split(encodeURIComponent(secret)).join("[redacted]");
  }
  return redacted;
}

export function gitOutput(gitBin: string, gitDir: string, args: string[]): string {
  const result = spawnSync(gitBin, ["--git-dir", gitDir, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

export function revParse(gitBin: string, gitDir: string, branch: string): string {
  return gitOutput(gitBin, gitDir, ["rev-parse", `refs/heads/${branch}`]);
}

export function showFile(gitBin: string, gitDir: string, branch: string, path: string): string {
  const result = spawnSync(gitBin, ["--git-dir", gitDir, "show", `refs/heads/${branch}:${path}`], {
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout : "";
}

/** `git merge-tree --write-tree` exit status: 0 clean, 1 conflicted. */
export function mergeTreeStatus(
  gitBin: string,
  gitDir: string,
  target: string,
  source: string,
): number {
  const result = spawnSync(
    gitBin,
    [
      "--git-dir",
      gitDir,
      "merge-tree",
      "--write-tree",
      `refs/heads/${target}`,
      `refs/heads/${source}`,
    ],
    { encoding: "utf8" },
  );
  return result.status ?? -1;
}

export function pushLines(logPath: string): string[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line === "push" || line.startsWith("push "));
}

/**
 * Point the repo at the forge URL and enable automatic conflict resolution.
 * CI repair is on only when the forge serves a pipeline (`ciRepair`).
 */
function patchWorkspace(worker: WorkerFixture, remoteUrl: string, ciRepair: boolean): void {
  const path = join(worker.workspaceDir, "workspace.toml");
  const remoteLine = `remote = "${worker.remote}"`;
  let text = readFileSync(path, "utf8");
  if (!text.includes(remoteLine) || !text.includes("[workspace]\ndashboard = false\n")) {
    throw new Error("generated workspace.toml did not have the expected shape");
  }
  text = text.replace(remoteLine, `remote = "${remoteUrl}"`);
  text = text.replace(
    "[workspace]\ndashboard = false\n",
    `[workspace]\ndashboard = false\nci_failure_fix = ${ciRepair}\nconflict_resolution = "auto"\n`,
  );
  writeFileSync(path, text);
}

/** The agent branch already holds the implementation the reviewer comments on. */
async function seedReviewBranch(worker: WorkerFixture, gitBin: string): Promise<void> {
  const git = (...args: string[]) => checkedCommand([gitBin, ...args], worker.seed, worker.env);
  await git("checkout", "-b", AGENT_BRANCH);
  writeFileSync(join(worker.seed, "src/greeting.ts"), WORLD_GREETING);
  await git("commit", "-am", "Implement greeting");
  await git("push", "origin", AGENT_BRANCH);
  await git("checkout", worker.baseBranch);
}

/** Diverge the agent branch and the target on the same line. */
async function seedConflictBranches(worker: WorkerFixture, gitBin: string): Promise<void> {
  const git = (...args: string[]) => checkedCommand([gitBin, ...args], worker.seed, worker.env);
  await git("checkout", "-b", AGENT_BRANCH);
  writeFileSync(join(worker.seed, "src/greeting.ts"), BRANCH_GREETING);
  await git("commit", "-am", "Branch greeting");
  await git("push", "origin", AGENT_BRANCH);
  await git("checkout", worker.baseBranch);
  writeFileSync(join(worker.seed, "src/greeting.ts"), BASE_GREETING);
  await git("commit", "-am", "Base greeting");
  await git("push", "origin", worker.baseBranch);
}

/** Record MR !1 the way the worker pipeline registers an MR it opened. */
export function registerMergeRequest(harness: Harness): void {
  registerGitlabMergeRequest(harness.worker, {
    instanceUrl: harness.codeHost.instanceUrl,
    projectPath: PROJECT_PATH,
    branch: AGENT_BRANCH,
    createdAt: REGISTERED_AT,
  });
}

export function processedEvents(dbPath: string, source: string): string[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return (
      db.query("SELECT external_id FROM processed_events WHERE source = ?").all(source) as Array<{
        external_id: string;
      }>
    ).map((row) => row.external_id);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * Build the worker, relay, forge, and proxy; seed the branches; and start the
 * worker. Returns once the startup poll tick has run with no MR registered and
 * the relay is long-polling from cursor 0. The caller registers the MR.
 */
export async function openHarness(owned: Owned, scenario: RelayHarnessScenario): Promise<Harness> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the relay GitLab fixture");
  const nonce = randomBytes(12).toString("hex");
  const relayToken = `drt_e2e${nonce}`;
  const forgeToken = `glpat-e2e-${randomBytes(16).toString("hex")}`;
  const secrets = [relayToken, forgeToken];

  const relay = new FakeRelay({ token: relayToken, holdMs: 1_000 });
  owned.relay = relay;
  const egress = await startRecordingProxy();
  owned.egress = egress;
  const worker = new WorkerFixture({
    rootPrefix: "devintern-e2e-relay-gitlab-",
    // A disabled automation is the configured work that keeps the worker up.
    automations: [
      {
        id: "keep-alive",
        enabled: false,
        prompt: "This disabled automation only keeps the workspace worker alive.",
        cron: "0 0 1 1 *",
      },
    ],
    workspaceTomlExtra: `poll_interval = ${POLL_INTERVAL_SECONDS}`,
    env: { WORKER_RELAY_URL: relay.url, ...proxyEnvironment(egress.url) },
  });
  owned.worker = worker;
  await worker.prepare();
  if (scenario.conflict) await seedConflictBranches(worker, gitBin);
  else await seedReviewBranch(worker, gitBin);

  const forge = new FakeGitlabForge({
    gitDir: worker.remote,
    gitBin,
    sourceBranch: AGENT_BRANCH,
    targetBranch: worker.baseBranch,
    token: forgeToken,
    ...(scenario.review ? { review: { ...scenario.review, reviewer: "e2e-reviewer" } } : {}),
    ...(scenario.ci
      ? { ci: { ...scenario.ci, sha: revParse(gitBin, worker.remote, AGENT_BRANCH) } }
      : {}),
  });
  owned.forge = forge;
  const proxy = new GitlabForgeProxy({
    forgeUrl: forge.baseUrl,
    token: forgeToken,
    members: { [REVIEWER_ID]: DEVELOPER_ACCESS },
  });
  owned.proxy = proxy;

  const remoteUrl = `${proxy.baseUrl}/${PROJECT_PATH}.git`;
  Object.assign(worker.env, {
    DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
    GITLAB_CODE_HOST_URL: proxy.baseUrl,
    GITLAB_CODE_HOST_TOKEN: forgeToken,
    DEVINTERN_REVIEW_WORKTREE_PATH: join(worker.root, "review-worktree"),
    ...scenario.env?.(worker.root),
  });
  const gitLog = installGitlabGitRewrite(worker, gitBin, remoteUrl);
  patchWorkspace(worker, remoteUrl, Boolean(scenario.ci));
  writeRelayState(worker.workspaceDir, relay.url, relayToken);

  const harness: Harness = {
    worker,
    forge,
    proxy,
    relay,
    gitBin,
    gitLog,
    codeHost: {
      provider: "gitlab",
      instanceUrl: proxy.baseUrl,
      projectId: "1",
      projectPath: PROJECT_PATH,
    },
    egress,
    secrets,
  };

  worker.start();
  await worker.waitForReady();
  await worker.waitForOutput(/Relay connected: .* \(Mode 2\)/, 20_000, "the relay acquirer");
  // The poller logs this, then runs its startup tick synchronously over an
  // empty registry; no MR exists yet, so that tick cannot run a job.
  await worker.waitForOutput(
    new RegExp(`Polling reviews on 0 registered GitLab MR\\(s\\) every ${POLL_INTERVAL_SECONDS}s`),
    20_000,
    "the GitLab registered-MR poller",
  );
  await waitForCursor(harness, 0, "the first relay long poll from cursor 0");
  return harness;
}

export function diagnostics(harness: Harness, detail = ""): string {
  const { worker, forge, proxy, relay } = harness;
  return redact(
    [
      detail,
      `relay requests: ${JSON.stringify(relay.requests)}`,
      `relay unexpected: ${JSON.stringify(relay.unexpectedRequests)}`,
      `refused egress: ${JSON.stringify(harness.egress.requests())}`,
      `forge requests: ${JSON.stringify(forge.requests)}`,
      `forge unexpected: ${JSON.stringify(forge.unexpected)}`,
      `forge auth failures: ${JSON.stringify(forge.authFailures)}`,
      `member lookups: ${JSON.stringify(proxy.memberLookups)}`,
      `replies: ${forge.discussionReplies.length}, notes: ${forge.notes.length}`,
      `agent: ${JSON.stringify(agentRuns(worker))}`,
      `pushes: ${JSON.stringify(pushLines(harness.gitLog))}`,
      worker.tail(),
    ]
      .filter(Boolean)
      .join("\n"),
    harness.secrets,
  );
}

/**
 * Wait until the worker polls from `seq` and has durably committed it. The
 * long poll runs ahead of the durable cursor while envelopes are in flight, so
 * a request from `seq` alone does not mean the job finished. The acquirer
 * persists the cursor only after an envelope's dispatch settles, so checking
 * it also waits for the job.
 */
export function waitForCursor(harness: Harness, seq: number, label: string, timeoutMs = 30_000) {
  return harness.worker.waitFor(
    label,
    () =>
      harness.relay.requests.some((r) => r.cursor === String(seq)) &&
      Number(harness.worker.pollCursor(`relay:${harness.relay.url}`) ?? 0) >= seq
        ? true
        : undefined,
    timeoutMs,
  );
}

/** Deterministic-agent records, including the prompt markers each run saw. */
export function agentRuns(
  worker: WorkerFixture,
): Array<{ mode: string; promptMarkers?: string[] }> {
  const path = worker.env.E2E_AGENT_INVOCATIONS;
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { mode: string; promptMarkers?: string[] });
}

/** First agent start recorded at or after `since`. */
export function agentStartSince(worker: WorkerFixture, since: number): number | undefined {
  return worker.agentTimeline().find((event) => event.event === "start" && event.at >= since)?.at;
}

/** Recursively list files under `dir`, skipping git object stores. */
function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === ".git" || entry.endsWith(".git")) continue;
    const path = join(dir, entry);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (stats.isDirectory()) files.push(...listFiles(path));
    else if (stats.isFile()) files.push(path);
  }
  return files;
}

/**
 * Nothing left loopback (the egress proxy refused and recorded no request),
 * and neither token (raw or URL-encoded) reaches worker output, logs, or any
 * file the run wrote. The seeded pairing file is the one place the relay token
 * is expected, so it is excluded.
 */
export function expectNoSecretLeaks(harness: Harness): void {
  const { worker, secrets } = harness;
  expect(harness.egress.requests(), "worker HTTP(S) left loopback").toEqual([]);
  const pairing = relayStatePath(worker.workspaceDir);
  for (const secret of secrets) {
    for (const form of [secret, encodeURIComponent(secret)]) {
      expect(worker.logs.includes(form), "worker output contains a credential").toBe(false);
    }
  }
  const leaked = listFiles(worker.root)
    .filter((path) => path !== pairing)
    .filter((path) => {
      const content = readFileSync(path).toString("latin1");
      return secrets.some(
        (secret) => content.includes(secret) || content.includes(encodeURIComponent(secret)),
      );
    })
    .map((path) => relative(worker.root, path));
  expect(leaked, "run artifacts contain a credential").toEqual([]);
}

/** Release every resource; report (or throw) anything that could not be removed. */
export async function release(owned: Owned, failure: unknown): Promise<void> {
  const residue: string[] = [];
  const attempt = async (label: string, step: () => Promise<void> | void) => {
    try {
      await step();
    } catch (error) {
      residue.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  // Stop the worker first so it is not polling servers that just vanished.
  const root = owned.worker?.root;
  await attempt("worker fixture", () => owned.worker?.dispose());
  await attempt("fake relay", () => owned.relay?.cleanup());
  await attempt("egress proxy", () => owned.egress?.close());
  await attempt("forge proxy", () => owned.proxy?.stop());
  await attempt("fake GitLab forge", () => owned.forge?.stop());
  if (root && existsSync(root)) residue.push(`temp root ${root} was not removed`);
  if (residue.length === 0) return;
  const message = `Cleanup left residue:\n${residue.join("\n")}`;
  if (failure) console.error(message);
  else throw new Error(message);
}

/**
 * A unique `E2EPROMPTMARKER<kind><hex>` token the deterministic agent records
 * when it reaches the prompt. `kind` must be uppercase alphanumeric.
 */
export function promptMarker(kind: string): string {
  return `E2EPROMPTMARKER${kind}${randomBytes(6).toString("hex").toUpperCase()}`;
}

/** A failed job whose name and trace each carry a unique prompt marker. */
export function ciScenario(): {
  jobMarker: string;
  traceMarker: string;
  ci: Omit<FakeGitlabCiFailure, "sha">;
} {
  const jobMarker = promptMarker("JOB");
  const traceMarker = promptMarker("TRACE");
  return {
    jobMarker,
    traceMarker,
    ci: {
      pipelineId: PIPELINE_ID,
      jobId: JOB_ID,
      jobName: `unit-${jobMarker}`,
      // E2E_CI_FIX_MARKER selects the deterministic agent's CI-repair mode.
      trace: `$ bun test\nE2E_CI_FIX_MARKER greeting assertion failed ${traceMarker}\nJob failed: exit code 1\n`,
    },
  };
}

/** Pipeline, job, trace, and commit-status reads, in order. */
export function ciRequests(forge: FakeGitlabForge, from = 0): string[] {
  return forge.requests
    .slice(from)
    .map((request) => request.path)
    .filter((path) => /\/(pipelines|jobs|statuses)(\/|\?|$)/.test(path));
}

export const PIPELINE_JOBS_PATH = `/api/v4/projects/1/pipelines/${PIPELINE_ID}/jobs?include_retried=false&per_page=100&page=1`;

export function pipelinesFor(sha: string): string {
  return `/api/v4/projects/1/pipelines?sha=${sha}&per_page=100&page=1`;
}

/**
 * Exactly one CI-repair run saw every expected prompt marker (job names and
 * traces reach the prompt only via the forge), read each expected job's trace,
 * pushed one commit on top of `headBefore`, and was recorded with the
 * CI-repair origin. Returns the new head.
 */
export function expectCiRepair(
  harness: Harness,
  headBefore: string,
  expected: { markers: string[]; traceJobIds?: number[] },
  detail: string,
): string {
  const { worker, forge, gitBin } = harness;
  const runs = agentRuns(worker);
  expect(runs, detail).toHaveLength(1);
  expect(runs[0]?.mode, detail).toBe("ci");
  for (const marker of expected.markers) {
    expect(runs[0]?.promptMarkers ?? [], detail).toContain(marker);
  }

  const headAfter = revParse(gitBin, worker.remote, AGENT_BRANCH);
  expect(headAfter, detail).not.toBe(headBefore);
  // A fast-forward on the old head: history was not rewritten.
  expect(
    gitOutput(gitBin, worker.remote, ["rev-list", "--parents", "-n", "1", headAfter])
      .split(/\s+/)
      .slice(1),
    detail,
  ).toEqual([headBefore]);
  expect(showFile(gitBin, worker.remote, AGENT_BRANCH, "src/greeting.ts"), detail).toBe(
    CI_GREETING,
  );
  expect(pushLines(harness.gitLog), detail).toHaveLength(1);
  expect(
    worker.runRecords().filter((run) => run.origin === "ci_fix"),
    detail,
  ).toHaveLength(1);

  const paths = ciRequests(forge);
  expect(paths, detail).toContain(pipelinesFor(headBefore));
  expect(paths, detail).toContain(PIPELINE_JOBS_PATH);
  for (const jobId of expected.traceJobIds ?? [JOB_ID]) {
    expect(paths, detail).toContain(traceFor(jobId));
  }
  expect(forge.unexpected, detail).toEqual([]);
  expect(forge.authFailures, detail).toEqual([]);
  return headAfter;
}

export function traceFor(jobId: number): string {
  return `/api/v4/projects/1/jobs/${jobId}/trace`;
}

/** The relay stayed authorized and strict, the worker is up, and nothing leaked. */
export function expectHealthyRelayRun(harness: Harness, detail: string): void {
  expect(
    harness.relay.requests.every((request) => request.authorized),
    detail,
  ).toBe(true);
  expect(harness.relay.unexpectedRequests, detail).toEqual([]);
  expect(harness.worker.running, detail).toBe(true);
  expectNoSecretLeaks(harness);
}

/**
 * Open a harness for `scenario`, run `body`, and release every resource even
 * after an assertion failure. The body's failure wins over cleanup residue.
 */
export async function withRelayHarness(
  scenario: RelayHarnessScenario,
  body: (harness: Harness) => Promise<void>,
): Promise<void> {
  const owned: Owned = {};
  let failure: unknown;
  try {
    await body(await openHarness(owned, scenario));
  } catch (error) {
    failure = error;
  } finally {
    await release(owned, failure);
  }
  if (failure) throw failure;
}
