/**
 * `devintern worker init --non-interactive` against the offline Trello, Azure
 * DevOps, and Asana fakes: the tracker credential probe and query dry run
 * (`tracker-auth` and `query` checks in
 * `packages/code/src/lib/init/worker-init-steps.ts`) and the "never save
 * rejected input" rollback (`rollbackWrites`). Jira, Linear, and GitLab Issues
 * are in `worker-init-trackers.test.ts`.
 *
 * Credentials go only through a 0600 `--env-file` with random per-run
 * tokens; each fake answers any other token with the provider's 401. Endpoint
 * overrides the product reads from the process environment (Trello's base
 * URL, the Azure DevOps and Asana fake opt-ins) go in the child environment.
 * A recording proxy catches any request that tries to leave the machine.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import type { CommandResult } from "../../helpers/process";
import { randomToken } from "../../helpers/worker-doctor";
import { parseReport } from "../../helpers/worker-init";
import type { WorkerInitFixture, WorkerInitReport } from "../../helpers/worker-init";
import {
  check,
  expectClean,
  filesContaining,
  initTracker,
  withInitFixture,
  writeEnvFile,
} from "../../helpers/worker-init-trackers";
import { FakeAsanaTracker } from "../../providers/fake-asana";
import { FakeAzureDevOpsTracker } from "../../providers/fake-azure-devops";
import { FakeTrelloTracker } from "../../providers/fake-trello";

const cliTest = test.skipIf(!existsSync(cliPath));

const QUERY_HINT =
  "Fix [defaults].task_query in workspace.toml (renamed status, project, or field?)";

/** A rejected credential: failure report, query skipped, nothing written. */
function expectRejectedCredentials(
  fixture: WorkerInitFixture,
  result: CommandResult,
  secrets: readonly string[],
  message: unknown,
  hint: string,
): void {
  expectClean(result, secrets);
  expect(result.exitCode, result.stdout).toBe(1);
  const report = parseReport(result.stdout);
  expect(report).toMatchObject({ result: "failure", filesWritten: [] });
  expect(check(report, "tracker-auth")).toMatchObject({ status: "fail", message, hint });
  expect(check(report, "query")).toMatchObject({
    status: "skipped",
    message: "not run: the tracker rejected the credentials",
  });
  expect(report.nextSteps.map((step) => step.id)).toContain("fix-credentials");
  expect(fixture.workspaceFiles()).toEqual([]);
}

/** A query the tracker rejects: the probe passed, the dry run failed, nothing written. */
function expectRejectedQuery(
  fixture: WorkerInitFixture,
  result: CommandResult,
  secrets: readonly string[],
  message: unknown,
): void {
  expectClean(result, secrets);
  expect(result.exitCode, result.stdout).toBe(1);
  const report = parseReport(result.stdout);
  expect(report).toMatchObject({ result: "failure", filesWritten: [] });
  expect(check(report, "tracker-auth")?.status).toBe("pass");
  expect(check(report, "query")).toMatchObject({ status: "fail", message, hint: QUERY_HINT });
  expect(report.nextSteps.map((step) => step.id)).toEqual(
    expect.arrayContaining(["fix-query", "retry"]),
  );
  expect(fixture.workspaceFiles()).toEqual([]);
}

/** A successful run: both checks pass, the query and credentials are saved 0600. */
function expectSaved(
  fixture: WorkerInitFixture,
  result: CommandResult,
  secrets: readonly string[],
  expected: { tracker: string; query: string; auth: string; matches: string },
): WorkerInitReport {
  expectClean(result, secrets);
  expect(result.exitCode, result.stdout).toBe(0);
  const report = parseReport(result.stdout);
  expect(report).toMatchObject({
    result: "success",
    tracker: expected.tracker,
    taskQuery: expected.query,
  });
  expect(check(report, "tracker-auth")).toMatchObject({ status: "pass", message: expected.auth });
  expect(check(report, "query")).toMatchObject({
    status: "pass",
    message: `${expected.tracker} ([defaults]): ${expected.matches}`,
  });
  expect(report.checks.filter((entry) => entry.status === "fail")).toEqual([]);
  expect(fixture.workspaceFiles()).toEqual([".env", "workspace.toml"]);
  expect(fixture.config().defaults).toMatchObject({
    tracker: expected.tracker,
    task_query: expected.query,
  });
  expect(statSync(fixture.envPath).mode & 0o777).toBe(0o600);
  return report;
}

cliTest(
  "worker init --non-interactive on fake Trello: probe and dry run pass, a rejected token or unknown board is never saved",
  async () => {
    const apiKey = randomToken("e2etrelloinitkey");
    const apiToken = randomToken("e2etrelloinittoken");
    const wrongToken = randomToken("e2etrellowrong");
    const marker = randomToken("e2etrelloinit");
    const query = `is:open ${marker}`;
    const tracker = new FakeTrelloTracker({ apiKey, apiToken });
    await withInitFixture([tracker], async (fixture) => {
      await tracker.createTicket({ title: "Ready one", body: `First.\n\n${marker}\n` });
      await tracker.createTicket({ title: "Ready two", body: `Second.\n\n${marker}\n` });
      await tracker.createTicket({ title: "Decoy", body: "Outside the query." });
      // Like LINEAR_API_URL, the init probe ignores TRELLO_API_BASE_URL in
      // --env-file (it would reach api.trello.com), so it goes in the child env.
      const { TRELLO_API_BASE_URL, TRELLO_DEFAULT_BOARD_ID } = tracker.environment();
      fixture.env.TRELLO_API_BASE_URL = TRELLO_API_BASE_URL!;
      const credentials = (token: string, board = TRELLO_DEFAULT_BOARD_ID!) => ({
        TRELLO_DEFAULT_BOARD_ID: board,
        TRELLO_API_KEY: apiKey,
        TRELLO_API_TOKEN: token,
      });
      const secrets = [apiKey, apiToken, wrongToken];

      // Rejected token: the probe gets Trello's plain-text 401, no search runs.
      const envFile = writeEnvFile(fixture, credentials(wrongToken));
      const rejected = await initTracker(fixture, "trello", envFile, ["--task-query", query]);
      expectRejectedCredentials(
        fixture,
        rejected,
        secrets,
        "Trello rejected the credentials (HTTP 401): Trello API error (401): invalid token",
        "Check TRELLO_API_KEY, TRELLO_API_TOKEN in the environment or --env-file",
      );
      expect(tracker.searches).toEqual([]);
      expect(tracker.requests.some((request) => !request.credentialsMatched)).toBe(true);

      // A board short link Trello does not know: the probe passes, resolving the
      // board for the dry run gets Trello's 404, and no search runs.
      const unknownBoard = randomToken("nb").slice(0, 8);
      writeEnvFile(fixture, credentials(apiToken, unknownBoard));
      const missingBoard = await initTracker(fixture, "trello", envFile, ["--task-query", query]);
      expectRejectedQuery(
        fixture,
        missingBoard,
        secrets,
        "trello ([defaults]): Trello API error (404): The requested resource was not found.",
      );
      const boardLookups = () =>
        tracker.requests.filter((request) => request.path.startsWith("/boards/"));
      expect(boardLookups().map(({ method, path }) => `${method} ${path}`)).toEqual([
        `GET /boards/${unknownBoard}`,
      ]);
      expect(tracker.searches).toEqual([]);

      // Happy path: probe and dry run pass; query, board, and token are saved.
      writeEnvFile(fixture, credentials(apiToken));
      const ok = await initTracker(fixture, "trello", envFile, ["--task-query", query]);
      expectSaved(fixture, ok, secrets, {
        tracker: "trello",
        query,
        auth: "Trello accepted TRELLO_API_KEY, TRELLO_API_TOKEN",
        matches: "2 tasks match",
      });
      expect(tracker.searches).toEqual([query]);
      const savedEnv = readFileSync(fixture.envPath, "utf8");
      expect(savedEnv).toContain(`TRELLO_API_TOKEN=${apiToken}`);
      expect(savedEnv).toContain(`TRELLO_DEFAULT_BOARD_ID=${TRELLO_DEFAULT_BOARD_ID}`);
      expect(filesContaining(fixture.root, wrongToken)).toEqual([]);
      expect(filesContaining(fixture.root, apiToken)).toEqual([envFile, fixture.envPath]);
      expect(tracker.unexpectedRequests).toEqual([]);
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive on fake Azure DevOps: probe and WIQL dry run pass, a rejected PAT or WIQL is never saved",
  async () => {
    const pat = randomToken("e2eazureinitpat");
    const wrongPat = randomToken("e2eazurewrong");
    // Azure DevOps sends the PAT as Basic auth with an empty user name.
    const basic = (value: string) => Buffer.from(`:${value}`).toString("base64");
    const marker = randomToken("E2EADOINIT");
    const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.Tags] CONTAINS '${marker}'`;
    const tracker = new FakeAzureDevOpsTracker({ pat });
    await withInitFixture([tracker], async (fixture) => {
      await tracker.createTicket({ title: "Ready one", body: "First.", labels: [marker] });
      await tracker.createTicket({ title: "Ready two", body: "Second.", labels: [marker] });
      await tracker.createTicket({ title: "Decoy", body: "Outside the query." });
      const {
        DEVINTERN_E2E_FAKE_AZURE_DEVOPS,
        TASK_TRACKER: _tracker,
        AZURE_DEVOPS_PAT: _pat,
        ...settings
      } = tracker.environment();
      // The fake-endpoint opt-in is read from the process environment only;
      // AZURE_DEVOPS_BASE_URL itself is honored from --env-file.
      fixture.env.DEVINTERN_E2E_FAKE_AZURE_DEVOPS = DEVINTERN_E2E_FAKE_AZURE_DEVOPS!;
      const credentials = (value: string) => ({ ...settings, AZURE_DEVOPS_PAT: value });
      const secrets = [pat, wrongPat, basic(pat), basic(wrongPat)];
      const queries = () => tracker.wiqlRequests.map((request) => request.query);

      // Rejected PAT: the probe gets Azure DevOps' bare 401, no WIQL runs.
      const envFile = writeEnvFile(fixture, credentials(wrongPat));
      const rejected = await initTracker(fixture, "azure-devops", envFile, ["--task-query", wiql]);
      expectRejectedCredentials(
        fixture,
        rejected,
        secrets,
        "Azure DevOps rejected the credentials (HTTP 401): Azure DevOps API error (401):",
        "Check AZURE_DEVOPS_ORG, AZURE_DEVOPS_PAT, AZURE_DEVOPS_PROJECT in the environment or --env-file",
      );
      expect(tracker.unauthorizedRequests).toBe(1);
      expect(tracker.projectListRequests).toBe(0);
      expect(queries()).toEqual([]);

      // Rejected WIQL: the probe passes, the query gets a TF51005 400.
      writeEnvFile(fixture, credentials(pat));
      const badWiql = `${wiql} AND [Custom.Missing${marker}] = 'x'`;
      const invalid = `TF51005: The query references a field that does not exist. Custom.Missing${marker}`;
      tracker.rejectWiqlContaining(`Custom.Missing${marker}`, invalid);
      const badQuery = await initTracker(fixture, "azure-devops", envFile, [
        "--task-query",
        badWiql,
      ]);
      expectRejectedQuery(
        fixture,
        badQuery,
        secrets,
        expect.stringContaining("azure-devops ([defaults]): Azure DevOps API error (400): "),
      );
      expect(check(parseReport(badQuery.stdout), "query")?.message).toContain("TF51005");
      expect(tracker.projectListRequests).toBe(1);
      expect(queries()).toEqual([badWiql]);

      // Happy path: probe and dry run pass; WIQL and PAT are saved.
      const ok = await initTracker(fixture, "azure-devops", envFile, ["--task-query", wiql]);
      expectSaved(fixture, ok, secrets, {
        tracker: "azure-devops",
        query: wiql,
        auth: "Azure DevOps accepted AZURE_DEVOPS_ORG, AZURE_DEVOPS_PAT, AZURE_DEVOPS_PROJECT",
        matches: "2 tasks match",
      });
      expect(tracker.projectListRequests).toBe(2);
      expect(queries()).toEqual([badWiql, wiql]);
      const savedEnv = readFileSync(fixture.envPath, "utf8");
      expect(savedEnv).toContain(`AZURE_DEVOPS_PAT=${pat}`);
      expect(savedEnv).toContain(`AZURE_DEVOPS_ORG=${settings.AZURE_DEVOPS_ORG}`);
      expect(savedEnv).toContain(`AZURE_DEVOPS_PROJECT=${settings.AZURE_DEVOPS_PROJECT}`);

      // A wrong PAT on the saved workspace (--yes): rolled back byte for byte.
      const configHash = fixture.hash(fixture.configPath);
      const envHash = fixture.hash(fixture.envPath);
      writeEnvFile(fixture, credentials(wrongPat));
      const rejectedAgain = await initTracker(fixture, "azure-devops", envFile, [
        "--task-query",
        wiql,
        "--yes",
      ]);
      expectClean(rejectedAgain, secrets);
      expect(rejectedAgain.exitCode, rejectedAgain.stdout).toBe(1);
      expect(check(parseReport(rejectedAgain.stdout), "tracker-auth")?.status).toBe("fail");
      expect(fixture.hash(fixture.configPath)).toBe(configHash);
      expect(fixture.hash(fixture.envPath)).toBe(envHash);
      expect(tracker.unauthorizedRequests).toBe(2);

      expect(filesContaining(fixture.root, wrongPat)).toEqual([envFile]);
      expect(filesContaining(fixture.root, pat)).toEqual([fixture.envPath]);
      expect(tracker.unexpectedRequests).toEqual([]);
    });
  },
  240_000,
);

cliTest(
  "worker init --non-interactive on fake Asana: probe and project listing pass, a rejected token or unknown project is never saved",
  async () => {
    const apiToken = randomToken("e2easanainitpat");
    const wrongToken = randomToken("e2easanawrong");
    const marker = randomToken("E2EASANAINIT");
    const tracker = new FakeAsanaTracker({ apiToken });
    const query = `project:${tracker.projectGidValue} ${marker}`;
    await withInitFixture([tracker], async (fixture) => {
      await tracker.createTicket({ title: `Ready one ${marker}`, body: "First." });
      await tracker.createTicket({ title: `Ready two ${marker}`, body: "Second." });
      await tracker.createTicket({ title: "Decoy", body: "Outside the query." });
      // The Asana client snapshots the fake opt-in and base URL from the
      // process environment at load, so both go in the child environment.
      const { DEVINTERN_E2E_FAKE_ASANA, ASANA_API_BASE_URL, ASANA_DEFAULT_PROJECT_GID } =
        tracker.environment();
      fixture.env.DEVINTERN_E2E_FAKE_ASANA = DEVINTERN_E2E_FAKE_ASANA!;
      fixture.env.ASANA_API_BASE_URL = ASANA_API_BASE_URL!;
      const credentials = (token: string) => ({
        ASANA_DEFAULT_PROJECT_GID: ASANA_DEFAULT_PROJECT_GID!,
        ASANA_API_TOKEN: token,
      });
      const secrets = [apiToken, wrongToken];

      // Rejected token: the probe (GET /projects) gets Asana's 401, no listing runs.
      const envFile = writeEnvFile(fixture, credentials(wrongToken));
      const rejected = await initTracker(fixture, "asana", envFile, ["--task-query", query]);
      expectRejectedCredentials(
        fixture,
        rejected,
        secrets,
        expect.stringContaining(
          'Asana rejected the credentials (HTTP 401): Asana API error (401): {"errors":[{"message":"Not Authorized"',
        ),
        "Check ASANA_API_TOKEN in the environment or --env-file",
      );
      expect(tracker.unauthorizedRequests).toBe(1);
      expect(tracker.projectListRequests).toBe(0);
      expect(tracker.projectTaskListings).toEqual([]);

      // Asana filters the listing locally, so the closest rejected query is a
      // project GID the token cannot see: the listing gets a 404.
      writeEnvFile(fixture, credentials(apiToken));
      const unknownGid = "1299999999999999";
      const unknownQuery = `project:${unknownGid} ${marker}`;
      const unknown = await initTracker(fixture, "asana", envFile, ["--task-query", unknownQuery]);
      expectRejectedQuery(
        fixture,
        unknown,
        secrets,
        expect.stringContaining("asana ([defaults]): Asana API error (404): "),
      );
      expect(tracker.projectListRequests).toBe(1);
      expect(tracker.projectTaskListings).toEqual([]);
      // The fake answers an unknown project with its routing diagnostic
      // (Asana's `errors` array shape, not Asana's exact message).
      expect(tracker.unexpectedRequests).toEqual([`Unknown fake Asana project: ${unknownGid}`]);

      // Happy path: probe and listing pass; query and token are saved.
      const ok = await initTracker(fixture, "asana", envFile, ["--task-query", query]);
      expectSaved(fixture, ok, secrets, {
        tracker: "asana",
        query,
        auth: "Asana accepted ASANA_API_TOKEN",
        matches: "2 tasks match",
      });
      expect(tracker.projectListRequests).toBe(2);
      expect(tracker.projectTaskListings).toEqual([tracker.projectGidValue]);
      const savedEnv = readFileSync(fixture.envPath, "utf8");
      expect(savedEnv).toContain(`ASANA_API_TOKEN=${apiToken}`);
      expect(savedEnv).toContain(`ASANA_DEFAULT_PROJECT_GID=${ASANA_DEFAULT_PROJECT_GID}`);
      expect(filesContaining(fixture.root, wrongToken)).toEqual([]);
      expect(filesContaining(fixture.root, apiToken)).toEqual([envFile, fixture.envPath]);
      expect(tracker.unexpectedRequests).toHaveLength(1);
    });
  },
  240_000,
);
