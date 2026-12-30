/**
 * `devintern worker init --non-interactive --tracker github` against
 * `providers/fake-github-issues.ts`: the token probe and query dry run, the
 * rollback of rejected input, `--create-label`, and the switch from a
 * `--tracker try` workspace. The token goes only
 * through a 0600 `--env-file`, the fixture PATH has no `gh`, and a recording
 * proxy catches any request that tries to leave the machine.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import { githubFakeEnvironment } from "../../helpers/github-fake-env";
import { randomToken } from "../../helpers/worker-doctor";
import { parseReport } from "../../helpers/worker-init";
import type { WorkerInitFixture } from "../../helpers/worker-init";
import {
  check,
  expectClean,
  filesContaining,
  initTracker,
  withInitFixture,
  writeEnvFile,
} from "../../helpers/worker-init-trackers";
import { installFakeAgent } from "../../helpers/try-mode";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const cliTest = test.skipIf(!existsSync(cliPath));
const DEFAULT_QUERY = "is:open label:devintern";

/** Point the fixture's CLI at the fake and return an `--env-file` writer for it. */
function useFake(fixture: WorkerInitFixture, github: FakeGitHubIssues) {
  Object.assign(fixture.env, githubFakeEnvironment(github.url));
  expect(Bun.which("gh", { PATH: fixture.env.PATH })).toBeNull();
  return (token: string) =>
    writeEnvFile(fixture, { GITHUB_TOKEN: token, GITHUB_REPO: github.slug });
}

cliTest(
  "worker init --non-interactive on fake GitHub Issues: a rejected token or query is never saved, a valid one reports the match count",
  async () => {
    const github = new FakeGitHubIssues(["devintern"]);
    const wrongToken = randomToken("ghp_e2e_wrong");
    const secrets = [github.token, wrongToken];
    await withInitFixture([github], async (fixture) => {
      const writeToken = useFake(fixture, github);
      for (const title of ["Ready one", "Ready two"]) {
        github.publish(github.createIssue(title, "Body.", ["devintern"]));
      }

      // Rejected token: nothing is saved and the user's --env-file is kept.
      const envFile = writeToken(wrongToken);
      const rejected = await initTracker(fixture, "github", envFile, ["--remove-env-file"]);
      expectClean(rejected, secrets);
      expect(rejected.exitCode, rejected.stdout).toBe(1);
      const rejectedReport = parseReport(rejected.stdout);
      expect(rejectedReport).toMatchObject({ result: "failure", filesWritten: [] });
      expect(check(rejectedReport, "tracker-auth")).toMatchObject({
        status: "fail",
        message:
          "GitHub: GitHub rejected GITHUB_TOKEN (HTTP 401): the token is invalid, expired, or revoked",
        hint: expect.stringContaining("pass the corrected GITHUB_TOKEN with --env-file"),
      });
      expect(check(rejectedReport, "query")).toMatchObject({
        status: "skipped",
        message: "not run: the tracker rejected the credentials",
      });
      expect(rejectedReport.nextSteps.map((step) => step.id)).toContain("fix-credentials");
      expect(fixture.workspaceFiles()).toEqual([]);
      expect(existsSync(envFile)).toBe(true);
      expect(github.searches("")).toEqual([]);

      // Rejected query: the token passes, the dry run gets GitHub's 422.
      writeToken(github.token);
      const badQuery = await initTracker(fixture, "github", envFile, [
        "--task-query",
        "is:open milestone:v1",
      ]);
      expectClean(badQuery, secrets);
      expect(badQuery.exitCode, badQuery.stdout).toBe(1);
      const badQueryReport = parseReport(badQuery.stdout);
      expect(badQueryReport).toMatchObject({ result: "failure", filesWritten: [] });
      expect(check(badQueryReport, "tracker-auth")?.status).toBe("pass");
      expect(check(badQueryReport, "query")).toMatchObject({
        status: "fail",
        message: expect.stringContaining("GitHub API error (422)"),
      });
      expect(badQueryReport.nextSteps.map((step) => step.id)).toContain("fix-query");
      expect(fixture.workspaceFiles()).toEqual([]);

      // Valid setup: the match count is reported and the workspace is written.
      const ok = await initTracker(fixture, "github", envFile);
      expectClean(ok, secrets);
      expect(ok.exitCode, ok.stdout).toBe(0);
      const report = parseReport(ok.stdout);
      expect(report).toMatchObject({
        result: "success",
        tracker: "github",
        taskQuery: DEFAULT_QUERY,
      });
      expect(check(report, "tracker-auth")?.status).toBe("pass");
      expect(check(report, "query")).toMatchObject({
        status: "pass",
        message: "github ([defaults]): 2 tasks match",
      });
      expect(report.checks.filter((entry) => entry.status === "fail")).toEqual([]);
      expect(fixture.config().defaults).toMatchObject({
        tracker: "github",
        task_query: DEFAULT_QUERY,
      });
      expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
      const savedEnv = readFileSync(fixture.envPath, "utf8");
      // A boolean, so a failure does not print the token.
      expect(savedEnv.includes(`GITHUB_TOKEN=${github.token}`)).toBe(true);
      expect(savedEnv).toContain(`GITHUB_REPO=${github.slug}`);

      // A wrong token over the saved workspace (--yes) is rolled back byte for byte.
      const configHash = fixture.hash(fixture.configPath);
      const envHash = fixture.hash(fixture.envPath);
      writeToken(wrongToken);
      const again = await initTracker(fixture, "github", envFile, ["--yes"]);
      expectClean(again, secrets);
      expect(again.exitCode, again.stdout).toBe(1);
      expect(check(parseReport(again.stdout), "tracker-auth")?.status).toBe("fail");
      expect(fixture.hash(fixture.configPath)).toBe(configHash);
      expect(fixture.hash(fixture.envPath)).toBe(envHash);

      expect(filesContaining(fixture.root, wrongToken)).toEqual([envFile]);
      expect(filesContaining(fixture.root, github.token)).toEqual([fixture.envPath]);
      expect(github.writes()).toEqual([]);
      expect(github.unexpectedRequests).toEqual([]);
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive on fake GitHub Issues: a query with no matches warns, and --create-label creates the devintern label exactly once",
  async () => {
    const github = new FakeGitHubIssues([]);
    const labelsPath = `/repos/${github.slug}/labels`;
    await withInitFixture([github], async (fixture) => {
      const envFile = useFake(fixture, github)(github.token);

      // No issues and no label, without --create-label: warnings only, no write.
      const plain = await initTracker(fixture, "github", envFile);
      expectClean(plain, [github.token]);
      expect(plain.exitCode, plain.stdout).toBe(0);
      const plainReport = parseReport(plain.stdout);
      expect(plainReport).toMatchObject({ result: "success", taskQuery: DEFAULT_QUERY });
      expect(plainReport.labelCreated).toBeUndefined();
      expect(check(plainReport, "query")).toMatchObject({
        status: "warn",
        message: "github ([defaults]): 0 tasks match",
      });
      expect(check(plainReport, "label")).toMatchObject({
        status: "warn",
        message: "GitHub has no devintern label yet, so the default query matches nothing",
        hint: "Re-run with --create-label to create it, or create the devintern label in GitHub",
      });
      expect(fixture.workspaceFiles()).toContain("workspace.toml");
      expect(github.writes()).toEqual([]);

      const create = await initTracker(fixture, "github", envFile, ["--create-label"]);
      expectClean(create, [github.token]);
      expect(create.exitCode, create.stdout).toBe(0);
      const createReport = parseReport(create.stdout);
      expect(createReport.labelCreated).toBe(true);
      expect(check(createReport, "label")).toMatchObject({
        status: "pass",
        message: "Created the devintern label in GitHub",
      });
      expect(github.writes().map(({ method, path, status }) => [method, path, status])).toEqual([
        ["POST", labelsPath, 201],
      ]);
      expect(github.labelCreations).toEqual([
        { name: "devintern", color: "5319e7", description: expect.any(String) },
      ]);

      const rerun = await initTracker(fixture, "github", envFile, ["--create-label"]);
      expectClean(rerun, [github.token]);
      expect(rerun.exitCode, rerun.stdout).toBe(0);
      const rerunReport = parseReport(rerun.stdout);
      expect(rerunReport.labelCreated).toBeUndefined();
      expect(check(rerunReport, "label")).toMatchObject({
        status: "pass",
        message: "GitHub has the devintern label",
      });
      expect(github.writes()).toHaveLength(1);
      // The only 404s are the lookups made while the label did not exist.
      expect(new Set(github.unexpectedRequests.map((r) => `${r.method} ${r.path}`))).toEqual(
        new Set([`GET ${labelsPath}/devintern`]),
      );
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive: a try workspace switched to fake GitHub Issues without --task-query gets the GitHub default query",
  async () => {
    const github = new FakeGitHubIssues(["devintern"]);
    await withInitFixture([github], async (fixture) => {
      await installFakeAgent(fixture);
      const tried = await fixture.run([
        "worker",
        "init",
        "--non-interactive",
        "--tracker",
        "try",
        "--repo-from-cwd",
        "--json",
      ]);
      expect(tried.exitCode, tried.stdout).toBe(0);
      expect(fixture.config().defaults).toMatchObject({
        tracker: "markdown",
        task_query: "status=todo",
      });

      github.publish(github.createIssue("Ready one", "Body.", ["devintern"]));
      const envFile = useFake(fixture, github)(github.token);
      const configHash = fixture.hash(fixture.configPath);

      // Without --yes: refused, and the report shows the query --yes would write.
      const refused = await initTracker(fixture, "github", envFile);
      expectClean(refused, [github.token]);
      expect(refused.exitCode, refused.stdout).toBe(1);
      expect(parseReport(refused.stdout)).toMatchObject({
        code: "workspace_exists",
        taskQuery: DEFAULT_QUERY,
        filesWritten: [],
      });
      expect(fixture.hash(fixture.configPath)).toBe(configHash);

      const switched = await initTracker(fixture, "github", envFile, ["--yes"]);
      expectClean(switched, [github.token]);
      expect(switched.exitCode, switched.stdout).toBe(0);
      const report = parseReport(switched.stdout);
      expect(report).toMatchObject({
        result: "success",
        tracker: "github",
        taskQuery: DEFAULT_QUERY,
      });
      expect(report.warnings).toContain(
        `The saved query "status=todo" was for markdown; picking up tasks that match ${DEFAULT_QUERY}`,
      );
      expect(check(report, "query")).toMatchObject({
        status: "pass",
        message: "github ([defaults]): 1 task matches",
      });
      expect(check(report, "label")?.status).toBe("pass");
      expect(fixture.config().defaults).toMatchObject({
        tracker: "github",
        task_query: DEFAULT_QUERY,
      });

      const again = await initTracker(fixture, "github", envFile, ["--yes"]);
      expectClean(again, [github.token]);
      expect(again.exitCode, again.stdout).toBe(0);
      expect(parseReport(again.stdout)).toMatchObject({ result: "unchanged", filesWritten: [] });
      expect(github.unexpectedRequests).toEqual([]);
    });
  },
  240_000,
);
