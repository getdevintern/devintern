/**
 * `devintern worker init --non-interactive` against offline tracker fakes:
 * the tracker credential probe and query dry run (`tracker-auth` and `query`
 * checks in `packages/code/src/lib/init/worker-init-steps.ts`), the "never
 * save rejected input" rollback (`rollbackWrites`), `--remove-env-file`, and
 * `--create-label` / the query-labels check on GitLab Issues.
 *
 * Credentials go only through a 0600 `--env-file` with random per-run
 * tokens; each fake answers any other token with the provider's 401. A
 * recording proxy catches any request that tries to leave the machine.
 */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import type { CommandResult } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { dotenv, randomToken } from "../../helpers/worker-doctor";
import { STACK_TRACE_PATTERNS, WorkerInitFixture, parseReport } from "../../helpers/worker-init";
import type { WorkerInitReport } from "../../helpers/worker-init";
import { FakeGitLabIssues } from "../../providers/fake-gitlab-issues";
import { FakeJiraTracker } from "../../providers/fake-jira";
import { FakeLinearTracker } from "../../providers/fake-linear";

const cliTest = test.skipIf(!existsSync(cliPath));

/**
 * Stack-trace markers, minus the bare `Error: ` one: a tracker's own error
 * text in a check message (`JIRA API Error: 401 …`) is expected output.
 */
const TRACE_PATTERNS = STACK_TRACE_PATTERNS.filter((pattern) => pattern.source !== "\\bError: ");

/**
 * One fixture (temp HOME, workspace, bare origin, stub agent) behind a
 * refusing proxy, plus the fakes the test started. Every resource is
 * released in `finally`, each step attempted even when an earlier one throws.
 */
async function withInitFixture(
  fakes: Array<{ cleanup(): Promise<void> }>,
  body: (fixture: WorkerInitFixture) => Promise<void>,
): Promise<void> {
  const fixture = new WorkerInitFixture({ tasks: 0 });
  let proxy: RecordingProxy | undefined;
  const problems: unknown[] = [];
  try {
    proxy = await startRecordingProxy();
    Object.assign(fixture.env, proxyEnvironment(proxy.url));
    await fixture.seedRepository();
    await body(fixture);
    expect(proxy.requests()).toEqual([]);
  } finally {
    for (const step of [
      () => fixture.release(),
      ...fakes.map((fake) => () => fake.cleanup()),
      () => proxy?.close(),
    ]) {
      try {
        await step();
      } catch (error) {
        problems.push(error);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`worker-init-trackers cleanup failed: ${problems.map(String).join("; ")}`);
  }
}

/** Write a 0600 `--env-file` under the fixture root. */
function writeEnvFile(fixture: WorkerInitFixture, values: Record<string, string>): string {
  const path = join(fixture.root, "tracker.env");
  writeFileSync(path, dotenv(values), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/** `worker init --non-interactive --json` for one tracker, credentials from `envFile`. */
function initTracker(
  fixture: WorkerInitFixture,
  tracker: string,
  envFile: string,
  extra: string[] = [],
): Promise<CommandResult> {
  return fixture.run([
    "worker",
    "init",
    "--non-interactive",
    "--tracker",
    tracker,
    "--repo-from-cwd",
    "--env-file",
    envFile,
    "--json",
    ...extra,
  ]);
}

/** No secret, raw or URL-encoded, in stdout or stderr; no stack trace either. */
function expectClean(result: CommandResult, secrets: readonly string[]): void {
  for (const output of [result.stdout, result.stderr]) {
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
      expect(output).not.toContain(encodeURIComponent(secret));
    }
    for (const pattern of TRACE_PATTERNS) expect(output).not.toMatch(pattern);
  }
}

/** Regular files under `dir` (symlinks skipped) whose bytes contain `secret`. */
function filesContaining(dir: string, secret: string): string[] {
  const encoded = encodeURIComponent(secret);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      const text = readFileSync(path).toString("latin1");
      return text.includes(secret) || text.includes(encoded);
    })
    .sort();
}

function check(report: WorkerInitReport, name: string) {
  return report.checks.find((entry) => entry.name === name);
}

cliTest(
  "worker init --non-interactive on fake Jira: probe and dry run pass, a rejected token or JQL is never saved",
  async () => {
    const token = randomToken("e2e-jira-init-");
    const wrongToken = randomToken("e2e-jira-wrong-");
    const marker = randomToken("E2EINIT");
    const query = `text ~ "${marker}"`;
    const tracker = new FakeJiraTracker({ apiToken: token });
    await withInitFixture([tracker], async (fixture) => {
      await tracker.createTicket({ title: "Ready one", body: `First.\n\n${marker}\n` });
      await tracker.createTicket({ title: "Ready two", body: `Second.\n\n${marker}\n` });
      await tracker.createTicket({ title: "Decoy", body: "Outside the query." });
      const { JIRA_BASE_URL, JIRA_EMAIL } = tracker.environment();
      const credentials = (apiToken: string) => ({
        JIRA_BASE_URL: JIRA_BASE_URL!,
        JIRA_EMAIL: JIRA_EMAIL!,
        JIRA_API_TOKEN: apiToken,
      });
      const secrets = [token, wrongToken];

      // Rejected credential: the probe gets Jira's 401; with --remove-env-file
      // the failed run still keeps the user's file, and nothing is saved.
      const envFile = writeEnvFile(fixture, credentials(wrongToken));
      const rejected = await initTracker(fixture, "jira", envFile, [
        "--task-query",
        query,
        "--remove-env-file",
      ]);
      expectClean(rejected, secrets);
      expect(rejected.exitCode, rejected.stdout).toBe(1);
      const rejectedReport = parseReport(rejected.stdout);
      expect(rejectedReport).toMatchObject({ result: "failure", filesWritten: [] });
      expect(check(rejectedReport, "tracker-auth")).toMatchObject({
        status: "fail",
        message: expect.stringContaining("JIRA rejected the credentials (HTTP 401)"),
        hint: "Check JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN in the environment or --env-file",
      });
      expect(check(rejectedReport, "query")).toMatchObject({
        status: "skipped",
        message: "not run: the tracker rejected the credentials",
      });
      expect(rejectedReport.nextSteps.map((step) => step.id)).toContain("fix-credentials");
      expect(fixture.workspaceFiles()).toEqual([]);
      expect(existsSync(envFile)).toBe(true);
      expect(tracker.unauthorizedRequests).toEqual(["/rest/api/3/myself"]);
      expect(tracker.searches).toEqual([]);

      // Rejected query: the probe passes, Jira answers the JQL with 400.
      writeEnvFile(fixture, credentials(token));
      const badQuery = `status = "Ready for Dev" AND ${query}`;
      tracker.rejectSearchesContaining('"Ready for Dev"', "The value 'Ready for Dev' is unknown.");
      const badQueryRun = await initTracker(fixture, "jira", envFile, ["--task-query", badQuery]);
      expectClean(badQueryRun, secrets);
      expect(badQueryRun.exitCode, badQueryRun.stdout).toBe(1);
      const badQueryReport = parseReport(badQueryRun.stdout);
      expect(badQueryReport).toMatchObject({ result: "failure", filesWritten: [] });
      expect(check(badQueryReport, "tracker-auth")?.status).toBe("pass");
      expect(check(badQueryReport, "query")).toMatchObject({
        status: "fail",
        message: expect.stringContaining("JIRA API Error: 400"),
      });
      expect(badQueryReport.nextSteps.map((step) => step.id)).toContain("fix-query");
      expect(fixture.workspaceFiles()).toEqual([]);
      expect(tracker.searches).toEqual([badQuery]);

      // Happy path: probe and dry run pass; JQL and credentials are saved.
      const ok = await initTracker(fixture, "jira", envFile, ["--task-query", query]);
      expectClean(ok, secrets);
      expect(ok.exitCode, ok.stdout).toBe(0);
      const report = parseReport(ok.stdout);
      expect(report).toMatchObject({ result: "success", tracker: "jira", taskQuery: query });
      expect(check(report, "tracker-auth")).toMatchObject({
        status: "pass",
        message: "JIRA accepted JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN",
      });
      expect(check(report, "query")).toMatchObject({
        status: "pass",
        message: "jira ([defaults]): 2 tasks match",
      });
      expect(report.checks.filter((entry) => entry.status === "fail")).toEqual([]);
      expect(tracker.searches).toEqual([badQuery, query]);
      expect(fixture.config().defaults).toMatchObject({ tracker: "jira", task_query: query });
      expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
      const savedEnv = readFileSync(fixture.envPath, "utf8");
      expect(savedEnv).toContain(`JIRA_BASE_URL=${JIRA_BASE_URL}`);
      expect(savedEnv).toContain(`JIRA_API_TOKEN=${token}`);
      // Without --remove-env-file the file stays and the report says it can go.
      expect(existsSync(envFile)).toBe(true);
      expect(report.warnings).toContainEqual(
        expect.stringContaining(`${envFile} still holds the credentials`),
      );

      const doctor = await fixture.run(["worker", "doctor"]);
      expectClean(doctor, secrets);
      expect(doctor.exitCode, doctor.stdout).toBe(0);
      expect(doctor.stdout).toContain("✅ Tracker credentials — jira ([defaults])");
      expect(doctor.stdout).toContain("✅ Task query — jira ([defaults]): 2 tasks match");

      // A wrong token on the saved workspace (--yes): rolled back byte for byte.
      const configHash = fixture.hash(fixture.configPath);
      const envHash = fixture.hash(fixture.envPath);
      writeEnvFile(fixture, credentials(wrongToken));
      const rejectedAgain = await initTracker(fixture, "jira", envFile, [
        "--task-query",
        query,
        "--yes",
      ]);
      expectClean(rejectedAgain, secrets);
      expect(rejectedAgain.exitCode, rejectedAgain.stdout).toBe(1);
      expect(check(parseReport(rejectedAgain.stdout), "tracker-auth")?.status).toBe("fail");
      expect(fixture.hash(fixture.configPath)).toBe(configHash);
      expect(fixture.hash(fixture.envPath)).toBe(envHash);
      expect(tracker.unauthorizedRequests).toHaveLength(2);

      // The rejected token lives only in the test's own --env-file; the
      // accepted one only in the workspace .env.
      expect(filesContaining(fixture.root, wrongToken)).toEqual([envFile]);
      expect(filesContaining(fixture.root, token)).toEqual([fixture.envPath]);
      expect(tracker.unexpectedRequests).toEqual([]);
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive on fake Linear: the probe is tracker-generic, and --remove-env-file deletes the file after success",
  async () => {
    const apiKey = randomToken("lin_api_e2einit");
    const marker = randomToken("E2ELININIT");
    const filter = JSON.stringify({ title: { containsIgnoreCase: marker } });
    const tracker = new FakeLinearTracker({ apiKey });
    await withInitFixture([tracker], async (fixture) => {
      await tracker.createTicket({ title: `Ready ${marker}`, body: "First." });
      await tracker.createTicket({ title: "Decoy", body: "Outside the filter." });

      // --remove-env-file without --env-file: one line, exit 1, nothing written.
      const noFile = await fixture.run([
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "linear",
        "--task-query",
        filter,
        "--repo-from-cwd",
        "--remove-env-file",
      ]);
      expect(noFile.exitCode).toBe(1);
      expect(noFile.stdout).toBe("");
      expect(noFile.stderr.trim()).toBe(
        "❌ --remove-env-file needs --env-file <path>. Run `devintern worker init --help` for options.",
      );
      expect(fixture.workspaceFiles()).toEqual([]);

      // LINEAR_API_URL is a test override the Linear client reads from the
      // process environment only, so it goes in the child environment.
      const { LINEAR_API_URL } = tracker.environment();
      fixture.env.LINEAR_API_URL = LINEAR_API_URL!;
      const envFile = writeEnvFile(fixture, { LINEAR_API_KEY: apiKey });
      const ok = await initTracker(fixture, "linear", envFile, [
        "--task-query",
        filter,
        "--remove-env-file",
      ]);
      expectClean(ok, [apiKey]);
      expect(ok.exitCode, ok.stdout).toBe(0);
      const report = parseReport(ok.stdout);
      expect(report).toMatchObject({ result: "success", tracker: "linear", taskQuery: filter });
      expect(check(report, "tracker-auth")).toMatchObject({
        status: "pass",
        message: "Linear accepted LINEAR_API_KEY",
      });
      expect(check(report, "query")).toMatchObject({
        status: "pass",
        message: "linear ([defaults]): 1 task matches",
      });
      expect(report.envFileRemoved).toBe(true);
      expect(existsSync(envFile)).toBe(false);
      const savedEnv = readFileSync(fixture.envPath, "utf8");
      expect(savedEnv).toContain(`LINEAR_API_KEY=${apiKey}`);
      expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
      expect(fixture.config().defaults).toMatchObject({ tracker: "linear", task_query: filter });
      expect(tracker.unauthorizedRequests).toBe(0);
      expect(filesContaining(fixture.root, apiKey)).toEqual([fixture.envPath]);

      const doctor = await fixture.run(["worker", "doctor"]);
      expectClean(doctor, [apiKey]);
      expect(doctor.exitCode, doctor.stdout).toBe(0);
      expect(doctor.stdout).toContain("✅ Task query — linear ([defaults]): 1 task matches");
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive on fake GitLab Issues: --create-label creates the devintern label once, never silently",
  async () => {
    const tracker = new FakeGitLabIssues();
    await withInitFixture([tracker], async (fixture) => {
      const { TASK_TRACKER: _tracker, ...settings } = tracker.environment();
      const envFile = writeEnvFile(fixture, settings);
      const secrets = [tracker.token];
      const labelPath = `/api/v4/projects/${encodeURIComponent(tracker.projectPath)}/labels`;
      const posts = () =>
        tracker.requests().filter((entry) => entry.method === "POST" && entry.path === labelPath);

      // Default query, label missing, no --create-label: a warning with the
      // fix in its hint; the run succeeds and creates nothing.
      const plain = await initTracker(fixture, "gitlab", envFile);
      expectClean(plain, secrets);
      expect(plain.exitCode, plain.stdout).toBe(0);
      const plainReport = parseReport(plain.stdout);
      expect(plainReport).toMatchObject({
        result: "success",
        taskQuery: "is:open label:devintern",
      });
      expect(check(plainReport, "label")).toEqual({
        name: "label",
        label: "devintern label",
        status: "warn",
        message: "GitLab has no devintern label yet, so the default query matches nothing",
        hint: "Re-run with --create-label to create it, or create the devintern label in GitLab",
      });
      expect(tracker.labelCreations).toEqual([]);
      expect(tracker.projectLabels).toEqual([]);

      // --create-label: exactly one POST with the devintern name and color.
      const create = await initTracker(fixture, "gitlab", envFile, ["--create-label"]);
      expectClean(create, secrets);
      expect(create.exitCode, create.stdout).toBe(0);
      const createReport = parseReport(create.stdout);
      expect(check(createReport, "label")).toMatchObject({
        status: "pass",
        message: "Created the devintern label in GitLab",
      });
      expect(createReport.labelCreated).toBe(true);
      // The workspace files were already saved by the first run.
      expect(createReport.result).toBe("unchanged");
      expect(tracker.labelCreations).toEqual([
        { name: "devintern", color: "#5319e7", description: expect.any(String) },
      ]);
      expect(posts().map((entry) => entry.status)).toEqual([201]);

      // Re-run: the label exists, nothing is created, the run is unchanged.
      const again = await initTracker(fixture, "gitlab", envFile, ["--create-label"]);
      expectClean(again, secrets);
      expect(again.exitCode, again.stdout).toBe(0);
      const againReport = parseReport(again.stdout);
      expect(againReport.result).toBe("unchanged");
      expect(againReport.labelCreated).toBeUndefined();
      expect(check(againReport, "label")).toMatchObject({
        status: "pass",
        message: "GitLab has the devintern label",
      });
      expect(posts()).toHaveLength(1);

      // A custom query naming a missing label: caught by query-labels, not created.
      const missing = randomToken("e2e-missing-");
      const custom = await initTracker(fixture, "gitlab", envFile, [
        "--task-query",
        `is:open label:${missing}`,
        "--yes",
      ]);
      expectClean(custom, secrets);
      expect(custom.exitCode, custom.stdout).toBe(0);
      const customReport = parseReport(custom.stdout);
      expect(check(customReport, "query-labels")).toMatchObject({
        status: "warn",
        message: `Label "${missing}" does not exist in ${tracker.projectPath}, so the query matches nothing until it exists`,
      });
      expect(customReport.nextSteps.find((step) => step.id === "fix-query")?.command).toContain(
        "--task-query '<query>'",
      );
      expect(posts()).toHaveLength(1);
      expect(tracker.projectLabels).toEqual(["devintern"]);
      expect(tracker.unexpectedRequests).toEqual([]);
    });
  },
  240_000,
);
