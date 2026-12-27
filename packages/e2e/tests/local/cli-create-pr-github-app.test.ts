/**
 * One-shot `devintern <task> --create-pr` with a customer-owned GitHub App,
 * offline.
 *
 * The scenario is the one of `cli-create-pr-github.test.ts`; `FakeGitHubApp`
 * verifies each App JWT and accepts only the right credential per endpoint.
 * With the App alone the PR is created with an installation token, a personal
 * token beside the App takes precedence, and an App that is not installed on
 * the repository leaves the pushed branch and a reported failure.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import { BASE_BRANCH, commitParents, revParse } from "../../helpers/gitlab-webhook-scenario";
import { AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { FakeGitHubApp } from "../../providers/fake-github-app";

const cliTest = test.skipIf(!existsSync(cliPath));

const TASK_KEY = "e2e-app-pr";
const FEATURE_BRANCH = `feature/${TASK_KEY}`;

let scenario: GitHubStandaloneScenario | undefined;
afterEachCleanup(() => {
  scenario?.dispose();
  scenario = undefined;
});

/**
 * Run a task with the App configured. Without `personalToken` the CLI has no
 * `GITHUB_TOKEN` and the fake authenticates as the App; with it the fake
 * accepts only the token.
 */
async function createPr(options: { personalToken?: boolean; installed?: boolean }) {
  const s = (scenario = new GitHubStandaloneScenario());
  await s.open(undefined, { servePull: false });
  const app = new FakeGitHubApp();
  app.installed = options.installed ?? true;
  if (!options.personalToken) {
    s.github.app = app;
    delete s.env.GITHUB_TOKEN;
  }
  const task = join(s.root, `${TASK_KEY}.md`);
  writeFileSync(task, `---\nkey: ${TASK_KEY}\n---\n# Expand the greeting\n\nSay Hello, world!\n`);
  const baseHead = revParse(s.gitBin, s.remote, BASE_BRANCH);
  const args = ["--create-pr", "--skip-clarity-check", "--skip-comments", "--no-update"];
  const result = await s.run([task, ...args], {
    E2E_AGENT_MODE: "implement",
    GITHUB_APP_ID: String(app.id),
    GITHUB_APP_PRIVATE_KEY_BASE64: app.privateKeyBase64,
  });

  const text = result.stdout + result.stderr;
  const secrets = [s.github.token, ...app.secrets()];
  const forms = secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  // Compared as a count so that a failure cannot print a secret.
  expect(forms.filter((form) => text.includes(form)).length).toBe(0);
  const output = forms.reduce((out, form) => out.replaceAll(form, "[redacted]"), s.output(result));

  // The branch is pushed in every case.
  const pushed = revParse(s.gitBin, s.remote, FEATURE_BRANCH);
  expect(commitParents(s.gitBin, s.remote, pushed), output).toEqual([baseHead]);
  expect(s.github.unexpectedRequests, output).toEqual([]);
  return { s, app, result, output };
}

/** Status and PR of the one recorded run. */
function recordedRun(s: GitHubStandaloneScenario) {
  const db = new Database(s.env.WEBHOOK_QUEUE_DB!, { readonly: true });
  try {
    return db.query("SELECT status, pr_url, outcome_reason FROM runs").all();
  } finally {
    db.close();
  }
}

cliTest(
  "--create-pr with only a GitHub App creates the PR with an installation token",
  async () => {
    const { s, app, result, output } = await createPr({});
    expect(result.exitCode, output).toBe(0);
    expect(result.stdout).toContain(`Pull request created: ${s.github.prUrl}`);
    expect(s.github.created).toMatchObject({ head: FEATURE_BRANCH, base: BASE_BRANCH });

    const repository = `/repos/${s.github.slug}`;
    const create = `POST ${repository}/pulls`;
    expect(app.callsWith("installation-token").filter((call) => call === create)).toHaveLength(1);
    // The JWT reaches App endpoints only, and nothing carries another credential.
    expect(new Set(app.callsWith("app-jwt"))).toEqual(
      new Set([
        // The commit identity (`slug[bot]`).
        "GET /app",
        `GET ${repository}/installation`,
        `POST /app/installations/${app.installationId}/access_tokens`,
      ]),
    );
    expect(app.callsWith("other")).toEqual([]);
    expect(recordedRun(s)).toMatchObject([{ status: "succeeded", pr_url: s.github.prUrl }]);
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "--create-pr with a token and a GitHub App uses the token",
  async () => {
    const { s, result, output } = await createPr({ personalToken: true });
    expect(result.exitCode, output).toBe(0);
    expect(result.stdout).toContain(`Pull request created: ${s.github.prUrl}`);
    expect(s.github.writes("POST", `/repos/${s.github.slug}/pulls`)).toHaveLength(1);
    // The fake accepts only the token here: any App call would be a 401.
    expect(
      s.github.requests.filter((r) => r.status === 401 || /^\/app|\/installation$/.test(r.path)),
      output,
    ).toEqual([]);
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "--create-pr with an App that is not installed on the repository pushes and reports the failure",
  async () => {
    const { s, app, result, output } = await createPr({ installed: false });
    const error = `GitHub App is not installed on repository ${s.github.slug}`;
    expect(result.stdout, output).toContain(
      `PR creation failed: GitHub App authentication failed: ${error}`,
    );
    expect(recordedRun(s)).toMatchObject([
      { status: "failed", pr_url: null, outcome_reason: expect.stringContaining(error) },
    ]);
    expect(s.github.pullCreateAttempts).toEqual([]);
    expect(app.callsWith("app-jwt")).toContain(`GET /repos/${s.github.slug}/installation`);
  },
  AGENT_TEST_TIMEOUT_MS,
);
