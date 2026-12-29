/**
 * Sentry regressions, and the pull request a Sentry fix run opens.
 *
 * The built worker polls `FakeSentryServer` through `base_url`. Scenarios that
 * need a pull request also run against `GitHubOfflineWorker`: a GitHub remote
 * mapped to a local bare repository, with `api.github.com` answered by the
 * loopback fake.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardBaseUrl, readQueueRows, waitForDashboardHealth } from "../../helpers/dashboard";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { checkedCommand } from "../../helpers/process";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerRunRecord } from "../../helpers/worker";
import { FakeSentryServer } from "../../providers/fake-sentry";

const ISSUE_ID = "4501";
const SHORT_ID = "E2E-4501";
const TASK_KEY = "sentry-e2e-4501";

function monitorConfig(baseUrl: string, maxPerTick = 1): string {
  return [
    "[[error_monitors]]",
    'id = "sentry"',
    'provider = "sentry"',
    'repo = "fixture"',
    'organization = "e2e-org"',
    'project = "e2e-project"',
    `base_url = "${baseUrl}"`,
    "poll_interval = 1",
    "min_occurrences = 1",
    `max_per_tick = ${maxPerTick}`,
    "comment_on_action = true",
  ].join("\n");
}

/** Raw and URL-encoded forms of every per-run credential. */
function secretForms(secrets: string[]): string[] {
  return [...new Set(secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]))];
}

function redact(text: string, secrets: string[]): string {
  return secretForms(secrets).reduce((out, form) => out.replaceAll(form, "[REDACTED]"), text);
}

interface Scenario {
  worker: WorkerFixture;
  sentry: FakeSentryServer;
  secrets: string[];
  dashboardUrl: string;
  diagnostics: () => string;
}

function scenario(
  worker: WorkerFixture,
  sentry: FakeSentryServer,
  port: number,
  secrets: string[],
): Scenario {
  return {
    worker,
    sentry,
    secrets,
    dashboardUrl: dashboardBaseUrl("127.0.0.1", port),
    diagnostics: () =>
      redact(
        [
          `runs: ${JSON.stringify(worker.runRecords())}`,
          `Sentry comments: ${JSON.stringify(sentry.commentRecords)}`,
          `Sentry list reads: ${sentry.issueReadCount}, details reads: ${sentry.issueDetailsRequestCount()}`,
          `unexpected requests: ${JSON.stringify(sentry.unexpectedRequests)}`,
          worker.tail(),
        ].join("\n"),
        secrets,
      ),
  };
}

async function startWorker({ worker, dashboardUrl, diagnostics }: Scenario): Promise<void> {
  worker.start();
  await worker.waitForReady();
  await waitForDashboardHealth(dashboardUrl, {
    assertAlive: () => {
      if (!worker.running) throw new Error(`worker exited\n${diagnostics()}`);
    },
    describe: diagnostics,
  });
}

function errorMonitorRuns(worker: WorkerFixture): WorkerRunRecord[] {
  return worker.runRecords().filter((record) => record.origin === "error_monitor");
}

/** Wait until exactly `count` error-monitor runs exist and every one succeeded. */
async function waitForSucceededRuns(s: Scenario, count: number): Promise<WorkerRunRecord[]> {
  const runs = await s.worker.waitFor(
    `${count} settled error-monitor run(s)`,
    () => {
      const found = errorMonitorRuns(s.worker);
      return found.length >= count && found.every((run) => run.status !== "in_progress")
        ? found
        : undefined;
    },
    60_000,
  );
  expect(
    runs.map((run) => run.status),
    s.diagnostics(),
  ).toEqual(Array.from({ length: count }, () => "succeeded"));
  return runs;
}

/**
 * Wait for `count` more issue-list reads. A read starts a new tick only after
 * the previous tick finished, so with `count >= 2` at least one whole tick,
 * claims included, ran against the state the fake had on entry.
 */
async function waitForMorePolls(s: Scenario, count = 3): Promise<void> {
  const before = s.sentry.issueReadCount;
  await s.worker.waitFor(
    `${count} more polls of the fake Sentry issue list`,
    () => (s.sentry.issueReadCount >= before + count ? true : undefined),
    20_000,
  );
}

/**
 * Report a new regression of the seeded issue, dated now. Waits out the
 * current second first when `after` is in it: a regression run's task key
 * carries the regression time in whole seconds.
 */
async function regress(s: Scenario, after = 0): Promise<string> {
  while (Math.floor(Date.now() / 1000) <= Math.floor(after / 1000)) await Bun.sleep(100);
  const at = new Date().toISOString();
  s.sentry.addRegression(ISSUE_ID, at);
  s.sentry.updateIssue(ISSUE_ID, { substatus: "regressed", lastSeen: at });
  return at;
}

function regressionTaskKey(at: string): string {
  return `${TASK_KEY}-regression-${Math.floor(Date.parse(at) / 1000)}`;
}

/** No credential, raw or URL-encoded, in the daemon's output or the dashboard's run list. */
async function assertNoSecrets(s: Scenario): Promise<void> {
  const response = await fetch(`${s.dashboardUrl}/api/runs`);
  expect(response.status, s.diagnostics()).toBe(200);
  // The daemon tees its console into these files; a missing one fails the read.
  const logFiles = ["worker.stdout.log", "worker.stderr.log"]
    .map((name) => join(s.worker.workspaceDir, name))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  expect(logFiles, s.diagnostics()).toContain("errors:sentry:sentry");
  const surfaces = {
    // stdout and stderr of the daemon, captured together.
    "worker output": s.worker.logs,
    "worker log files": logFiles,
    "dashboard /api/runs": await response.text(),
  };
  for (const [label, text] of Object.entries(surfaces)) {
    for (const form of secretForms(s.secrets)) {
      // A boolean, so a failure cannot echo the credential.
      expect(text.includes(form), `${label} contains a fake credential`).toBe(false);
    }
  }
}

test.skipIf(!existsSync(cliPath))(
  "a handled Sentry issue that regresses is re-run once per regression",
  async () => {
    const bystanderId = "4502";
    const sentry = new FakeSentryServer({
      issues: [
        { id: ISSUE_ID, shortId: SHORT_ID, substatus: "ongoing" },
        { id: bystanderId, shortId: `E2E-${bystanderId}`, substatus: "ongoing" },
      ],
    });
    const token = `sentry-e2e-${crypto.randomUUID()}`;
    const port = await freePort();
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-sentry-regression-",
      workspaceTomlExtra: monitorConfig(sentry.url, 2),
      dashboard: { port, tailscaleAutodetect: false },
    });
    const promptFile = join(worker.root, "agent-prompts.txt");
    worker.env.SENTRY_AUTH_TOKEN = token;
    worker.env.E2E_AGENT_PROMPT_FILE = promptFile;
    const s = scenario(worker, sentry, port, [token]);
    const runKeys = (id: string) =>
      errorMonitorRuns(worker)
        .map((run) => run.task_key)
        .filter((key) => key?.startsWith(`sentry-e2e-${id}`));
    try {
      await worker.prepare();
      await startWorker(s);

      // Each issue is handled once on first sight.
      await waitForSucceededRuns(s, 2);
      expect(runKeys(ISSUE_ID), s.diagnostics()).toEqual([TASK_KEY]);
      expect(runKeys(bystanderId), s.diagnostics()).toEqual([`sentry-e2e-${bystanderId}`]);
      expect(readFileSync(promptFile, "utf8")).not.toContain("regressed on");

      // Claimed and not regressed: polled again, with no issue-details read,
      // even though the bystander's activity already holds a fresh regression.
      sentry.addRegression(bystanderId, new Date().toISOString());
      await waitForMorePolls(s);
      expect(sentry.issueDetailsRequestCount(), s.diagnostics()).toBe(0);
      expect(errorMonitorRuns(worker), s.diagnostics()).toHaveLength(2);

      // `regressed`, but the only regression predates the handled run: the
      // details are read (once, cached while `lastSeen` holds) and nothing runs.
      sentry.addRegression(ISSUE_ID, "2026-01-01T12:00:00.000Z");
      sentry.updateIssue(ISSUE_ID, { substatus: "regressed", lastSeen: new Date().toISOString() });
      await waitForMorePolls(s, 4);
      expect(sentry.issueDetailsRequestCount(ISSUE_ID), s.diagnostics()).toBe(1);
      expect(runKeys(ISSUE_ID), s.diagnostics()).toEqual([TASK_KEY]);

      // First regression after the handled run: exactly one new run, and the
      // regression note reaches the agent.
      const first = await regress(s);
      await waitForSucceededRuns(s, 3);
      expect(runKeys(ISSUE_ID), s.diagnostics()).toEqual([TASK_KEY, regressionTaskKey(first)]);
      const note = `This issue was handled before, marked resolved, and regressed on ${first}.`;
      expect(readFileSync(promptFile, "utf8"), s.diagnostics()).toContain(note);

      // The same regression over later polls starts nothing.
      await waitForMorePolls(s, 4);
      expect(runKeys(ISSUE_ID), s.diagnostics()).toHaveLength(2);

      // A second, newer regression: exactly one more run.
      const second = await regress(s, Date.parse(first));
      await waitForSucceededRuns(s, 4);
      expect(runKeys(ISSUE_ID), s.diagnostics()).toEqual([
        TASK_KEY,
        regressionTaskKey(first),
        regressionTaskKey(second),
      ]);
      expect(readFileSync(promptFile, "utf8"), s.diagnostics()).toContain(
        `regressed on ${second}.`,
      );
      await waitForMorePolls(s, 4);
      expect(runKeys(ISSUE_ID), s.diagnostics()).toHaveLength(3);

      expect(runKeys(bystanderId), s.diagnostics()).toHaveLength(1);
      expect(sentry.issueDetailsRequestCount(bystanderId), s.diagnostics()).toBe(0);
      expect(sentry.unexpectedRequests, s.diagnostics()).toEqual([]);
      await assertNoSecrets(s);
    } finally {
      try {
        await sentry.cleanup();
      } finally {
        await worker.dispose();
      }
    }
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "a Sentry regression whose details cannot be read is checked again later and runs once",
  async () => {
    const sentry = new FakeSentryServer({
      issue: { id: ISSUE_ID, shortId: SHORT_ID, substatus: "ongoing" },
    });
    let worker: WorkerFixture | undefined;
    try {
      const token = `sentry-e2e-${crypto.randomUUID()}`;
      const port = await freePort();
      worker = new WorkerFixture({
        rootPrefix: "devintern-e2e-sentry-regression-read-",
        workspaceTomlExtra: monitorConfig(sentry.url),
        dashboard: { port, tailscaleAutodetect: false },
      });
      worker.env.SENTRY_AUTH_TOKEN = token;
      const s = scenario(worker, sentry, port, [token]);
      const { dbPath } = worker;
      const claims = () =>
        readQueueRows<{ external_id: string }>(
          dbPath,
          "processed_events",
          "SELECT external_id FROM processed_events WHERE source = 'errors:sentry:sentry' ORDER BY processed_at",
        ).map((row) => row.external_id);
      await worker.prepare();
      await startWorker(s);
      await waitForSucceededRuns(s, 1);
      expect(claims(), s.diagnostics()).toEqual([`issue:${ISSUE_ID}`]);

      sentry.setIssueDetailsFailure(500);
      const at = await regress(s);
      await worker.waitForOutput(
        /could not check for a regression for E2E-4501: Sentry API error \(HTTP 500\)[^\n]*It will be checked again on a later poll\./,
        30_000,
        "the failed regression check",
      );
      // Later polls read the details again, and still neither run nor claim.
      const failedReads = sentry.issueDetailsRequestCount(ISSUE_ID);
      await waitForMorePolls(s);
      expect(sentry.issueDetailsRequestCount(ISSUE_ID), s.diagnostics()).toBeGreaterThan(
        failedReads,
      );
      expect(errorMonitorRuns(worker), s.diagnostics()).toHaveLength(1);
      expect(claims(), s.diagnostics()).toEqual([`issue:${ISSUE_ID}`]);

      sentry.setIssueDetailsFailure(undefined);
      const runs = await waitForSucceededRuns(s, 2);
      expect(
        runs.map((run) => run.task_key),
        s.diagnostics(),
      ).toEqual([TASK_KEY, regressionTaskKey(at)]);
      await waitForMorePolls(s, 4);
      expect(errorMonitorRuns(worker), s.diagnostics()).toHaveLength(2);
      expect(claims(), s.diagnostics()).toEqual([
        `issue:${ISSUE_ID}`,
        `issue:${ISSUE_ID}@regressed:${Date.parse(at)}`,
      ]);
      expect(sentry.unexpectedRequests, s.diagnostics()).toEqual([]);
      await assertNoSecrets(s);
    } finally {
      try {
        await sentry.cleanup();
      } finally {
        await worker?.dispose();
      }
    }
  },
  180_000,
);

/** A GitHub-backed worker with the Sentry monitor and embedded dashboard configured. */
async function setupGitHubScenario(offline: GitHubOfflineWorker, sentry: FakeSentryServer) {
  await offline.setup();
  const { worker } = offline;
  const port = await freePort();
  const path = join(worker.workspaceDir, "workspace.toml");
  const toml = readFileSync(path, "utf8").replace(
    "dashboard = false",
    `dashboard = true\ndashboard_port = ${port}`,
  );
  writeFileSync(
    path,
    `${toml}\n[dashboard]\nallowed_origins = []\ntailscale_autodetect = false\n\n${monitorConfig(sentry.url)}\n`,
  );
  const token = `sentry-e2e-${crypto.randomUUID()}`;
  worker.env.SENTRY_AUTH_TOKEN = token;
  return scenario(worker, sentry, port, [token, offline.github.token]);
}

for (const terminal of ["closed", "merged"] as const) {
  test.skipIf(!existsSync(cliPath))(
    `a Sentry regression is not re-run while the fix PR is open, and runs once after it is ${terminal}`,
    async () => {
      const sentry = new FakeSentryServer({
        issue: { id: ISSUE_ID, shortId: SHORT_ID, substatus: "ongoing" },
      });
      const offline = new GitHubOfflineWorker();
      try {
        const s = await setupGitHubScenario(offline, sentry);
        const { github } = offline;
        await startWorker(s);

        const [run] = await waitForSucceededRuns(s, 1);
        expect(run?.task_key, s.diagnostics()).toBe(TASK_KEY);
        expect(github.created?.head, s.diagnostics()).toBe(`feature/${TASK_KEY}`);
        expect(github.pullCreateAttempts, s.diagnostics()).toHaveLength(1);

        const whileOpen = await regress(s);
        await s.worker.waitForOutput(
          /E2E-4501 regressed, but its fix PR is still open: https:\/\/github\.com\/e2e-org\/fixture\/pull\/7/,
          30_000,
          "the open-fix-PR skip",
        );
        await waitForMorePolls(s);
        expect(errorMonitorRuns(s.worker), s.diagnostics()).toHaveLength(1);
        expect(github.pullCreateAttempts, s.diagnostics()).toHaveLength(1);

        github.pullState = terminal;
        // The regression seen while the PR was open stays claimed: closing the
        // PR does not replay it.
        await waitForMorePolls(s);
        expect(errorMonitorRuns(s.worker), s.diagnostics()).toHaveLength(1);

        const afterClose = await regress(s, Date.parse(whileOpen));
        const runs = await waitForSucceededRuns(s, 2);
        expect(
          runs.map((record) => record.task_key),
          s.diagnostics(),
        ).toEqual([TASK_KEY, regressionTaskKey(afterClose)]);
        expect(github.created?.head, s.diagnostics()).toBe(
          `feature/${regressionTaskKey(afterClose)}`,
        );
        expect(github.pullCreateAttempts, s.diagnostics()).toHaveLength(2);

        await waitForMorePolls(s, 4);
        expect(errorMonitorRuns(s.worker), s.diagnostics()).toHaveLength(2);
        expect(github.pullCreateAttempts, s.diagnostics()).toHaveLength(2);
        expect(sentry.unexpectedRequests, s.diagnostics()).toEqual([]);
        await assertNoSecrets(s);
      } finally {
        sentry.stop();
        await offline.dispose();
      }
    },
    180_000,
  );
}

/**
 * A closing keyword directly in front of `id`, as Sentry, GitHub, and GitLab
 * read it from commit messages and PR text. Kept independent of the product's
 * own keyword list.
 */
function closesIssue(text: string, id: string): boolean {
  return new RegExp(
    `\\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?|implement(?:s|ed)?)\\b\\s*:?\\s*${id}\\b`,
    "i",
  ).test(text);
}

test.skipIf(!existsSync(cliPath))(
  "a Sentry fix PR title and commit subject carry the short ID without a closing keyword",
  async () => {
    // The issue title itself tries to close the issue, so the assertions cover
    // the sanitizer as well as the generated prefix.
    const sentry = new FakeSentryServer({
      issue: { id: ISSUE_ID, shortId: SHORT_ID, title: `Fixes ${SHORT_ID} [prod] crash in greet` },
    });
    // A zero-width space breaks the keyword; brackets become parentheses.
    const heading = `${SHORT_ID}: F​ixes ${SHORT_ID} (prod) crash in greet`;
    const offline = new GitHubOfflineWorker();
    try {
      // The check itself must catch the text this test guards against.
      for (const keyword of ["Fix", "Fixes", "fixed:", "Closes", "Resolved", "Implements"]) {
        expect(closesIssue(`${keyword} ${SHORT_ID}: crash`, SHORT_ID), keyword).toBe(true);
      }

      const s = await setupGitHubScenario(offline, sentry);
      const { github } = offline;
      await startWorker(s);

      const [run] = await waitForSucceededRuns(s, 1);
      const created = github.pullCreateAttempts;
      expect(created, s.diagnostics()).toHaveLength(1);
      const { title, body } = created[0] as { title: string; body: string };
      expect(title, s.diagnostics()).toBe(`[${TASK_KEY}] ${heading}`);
      expect(closesIssue(title, SHORT_ID), title).toBe(false);
      expect(closesIssue(body, SHORT_ID), body).toBe(false);

      const branch = `feature/${TASK_KEY}`;
      expect(run?.task_key, s.diagnostics()).toBe(TASK_KEY);
      const messages = await checkedCommand(
        [
          "git",
          "--git-dir",
          s.worker.remote,
          "log",
          "--format=%s%x00%B%x00",
          `${s.worker.baseBranch}..refs/heads/${branch}`,
        ],
        s.worker.root,
        s.worker.env,
      );
      const [subject, message] = messages.split("\0");
      expect(subject, s.diagnostics()).toContain(heading);
      expect(closesIssue(message ?? "", SHORT_ID), message).toBe(false);

      const comments = await s.worker.waitFor(
        "the Sentry success comment",
        () => (sentry.commentBodies.length > 0 ? sentry.commentBodies : undefined),
        15_000,
      );
      expect(comments, s.diagnostics()).toEqual([
        `🤖 DevIntern opened a fix: ${github.prUrl}. The issue stays open in Sentry until the fix ships.`,
      ]);
      expect(sentry.unexpectedRequests, s.diagnostics()).toEqual([]);
      await assertNoSecrets(s);
    } finally {
      sentry.stop();
      await offline.dispose();
    }
  },
  120_000,
);
