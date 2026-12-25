/**
 * GitHub App authentication in the built CLI's `devintern webhook serve`.
 *
 * A signed review is handled with a customer-owned GitHub App: the server signs
 * App JWTs, looks up the installation, exchanges a JWT for an installation
 * token, and commits as the App's bot. `FakeGitHubApp` verifies each JWT and
 * accepts only the right credential per endpoint. A refusing proxy records any
 * request that would leave the machine.
 */

import { beforeAll, expect, test } from "bun:test";
import { createSign, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAllCleanup, afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  GitHubWebhookScenario,
  QUIET_PERIOD_MS,
  REVIEWER_LOGIN,
} from "../../helpers/github-webhook-scenario";
import {
  AGENT_BRANCH,
  BASE_BRANCH,
  agentInvocations,
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { FakeGitHubApp } from "../../providers/fake-github-app";
import { FakeGitHubPulls } from "../../providers/fake-github-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

const KEY_FILE = "github-app.private-key.pem";
/** The fixture's own commit identity, which would hide the one the product sets. */
const GIT_IDENTITY = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

let proxy: RecordingProxy;
let scenario: GitHubWebhookScenario | undefined;
let pulls: FakeGitHubPulls | undefined;

beforeAll(async () => {
  proxy = await startRecordingProxy();
});

afterAllCleanup(() => proxy?.close());

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  proxy.reset();
  try {
    pulls?.stop();
  } finally {
    pulls = undefined;
    await open?.dispose();
  }
});

interface AppScenarioOptions {
  key: "path" | "base64";
  /** Also configure the personal token the scenario generates. */
  personalToken: boolean;
  installed?: boolean;
}

/** Start the server with App credentials and a review that mentions the App's bot. */
async function open(options: AppScenarioOptions) {
  const s = new GitHubWebhookScenario();
  scenario = s;
  const app = new FakeGitHubApp();
  app.installed = options.installed ?? true;
  await s.open({
    env: { GITHUB_APP_ID: String(app.id), ...proxyEnvironment(proxy.url) },
    omitEnv: options.personalToken ? GIT_IDENTITY : [...GIT_IDENTITY, "GITHUB_TOKEN"],
    prepare: () => {
      s.github.app = app;
      if (options.key === "base64") {
        s.standalone.env.GITHUB_APP_PRIVATE_KEY_BASE64 = app.privateKeyBase64;
        return;
      }
      const path = join(s.standalone.root, KEY_FILE);
      writeFileSync(path, app.privateKey, { mode: 0o600 });
      s.standalone.env.GITHUB_APP_PRIVATE_KEY_PATH = path;
    },
  });
  expect("GITHUB_TOKEN" in s.server.env).toBe(options.personalToken);
  expect(s.server.stdout).toContain(`Bot username: @${app.botLogin}`);

  const marker = `E2EPROMPTMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
  const body = `@${app.botLogin} please address the inline comment`;
  const review = s.github.addReview("CHANGES_REQUESTED", body);
  const comment = s.github.addReviewComment(
    `Please greet the reviewer. E2E_REVIEW_GREETING ${marker}`,
    "src/greeting.ts",
    review,
  );
  const before = { head: head(s), base: head(s, BASE_BRANCH) };
  const deliver = async () => {
    const payload = s.reviewPayload({ reviewId: review.id, body });
    const delivery = await s.deliver("pull_request_review", payload);
    expect(delivery.status, s.diagnostics()).toBe(200);
    expect(delivery.body.message).toBe("Review processing started");
    return delivery;
  };
  return { s, app, marker, comment, before, deliver };
}

const head = (s: GitHubWebhookScenario, branch = AGENT_BRANCH) =>
  revParse(s.standalone.gitBin, s.standalone.remote, branch);

/** No secret in the output or in any file but the key file, and nothing left the machine. */
function expectContained(s: GitHubWebhookScenario, key: AppScenarioOptions["key"]): void {
  // Compared as counts so that a failure cannot print a secret.
  expect(s.secretsInOutput().length).toBe(0);
  expect(s.secretsInFiles()).toEqual(key === "path" ? [KEY_FILE] : []);
  expect(proxy.requests()).toEqual([]);
}

for (const { name, key, personalToken } of [
  { name: "App credentials alone", key: "path", personalToken: false },
  { name: "App credentials beside a personal token", key: "base64", personalToken: true },
] as const) {
  cliTest(
    `signed GitHub review with ${name} is handled and committed as the App's bot`,
    async () => {
      const { s, app, marker, comment, before, deliver } = await open({ key, personalToken });
      const { gitBin, remote, invocationsPath, root, env } = s.standalone;

      const delivery = await deliver();
      await s.waitFor("the delivery to settle", () => s.deliverySettled(delivery.deliveryId));

      expect(agentInvocations(invocationsPath), s.diagnostics()).toEqual([
        { mode: "review", promptMarkers: [marker] },
      ]);
      expect(commitParents(gitBin, remote, head(s))).toEqual([before.head]);
      expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toContain(
        "Hello, reviewer!",
      );
      expect(head(s, BASE_BRANCH)).toBe(before.base);
      expect(s.pushLines()).toHaveLength(1);

      const identity = await checkedCommand(
        [gitBin, "--git-dir", remote, "log", "-1", "--format=%an <%ae>|%cn <%ce>", AGENT_BRANCH],
        root,
        env,
      );
      const bot = `${app.botLogin} <${app.id}+${app.botLogin}@users.noreply.github.com>`;
      expect(identity.trim()).toBe(`${bot}|${bot}`);

      // App endpoints saw only JWTs, repository endpoints only the installation
      // token, and nothing carried the personal token.
      const repository = `/repos/${s.github.slug}`;
      const lookup = `GET ${repository}/installation`;
      const exchange = `POST /app/installations/${app.installationId}/access_tokens`;
      expect(new Set(app.callsWith("app-jwt"))).toEqual(new Set(["GET /app", lookup, exchange]));
      expect(new Set(app.callsWith("installation-token"))).toEqual(
        new Set([
          `GET ${repository}/pulls/${s.github.number}/comments`,
          `GET ${repository}/collaborators/${REVIEWER_LOGIN}/permission`,
          `POST ${repository}/pulls/comments/${comment.id}/reactions`,
        ]),
      );
      expect(app.callsWith("other")).toEqual([]);
      expect(s.github.requests.filter((r) => r.status >= 400)).toEqual([]);
      // One client serves the whole run, so its calls share one cached token.
      expect(app.callsWith("app-jwt").filter((call) => call === exchange)).toHaveLength(1);
      expect(app.callsWith("app-jwt").filter((call) => call === lookup)).toHaveLength(1);
      // `iat` is backdated 60 seconds and `exp` is 10 minutes ahead.
      expect(app.acceptedClaims).toHaveLength(app.callsWith("app-jwt").length);
      for (const { iss, iat, exp } of app.acceptedClaims) {
        expect(iss).toBe(String(app.id));
        expect(exp - iat).toBe(660);
      }

      expect(s.github.reactions).toEqual([
        { kind: "pulls", commentId: comment.id, content: "hooray" },
      ]);
      expect(s.queuedEventStatuses()).toEqual([]);
      expectContained(s, key);
    },
    180_000,
  );
}

for (const { name, key, personalToken } of [
  { name: "and no personal token", key: "base64", personalToken: false },
  { name: "and never falls back to a personal token", key: "path", personalToken: true },
] as const) {
  cliTest(
    `signed GitHub review on a repository without the App runs nothing ${name}`,
    async () => {
      const { s, app, before, deliver } = await open({ key, personalToken, installed: false });

      await deliver();
      const error = `GitHub App is not installed on repository ${s.github.slug}`;
      await s.waitFor("the installation error", () => s.server.stderr.includes(error), 30_000);
      await Bun.sleep(QUIET_PERIOD_MS);

      expect(agentInvocations(s.standalone.invocationsPath)).toEqual([]);
      expect(head(s)).toBe(before.head);
      expect(head(s, BASE_BRANCH)).toBe(before.base);
      expect(s.pushLines()).toEqual([]);
      expect(app.callsWith("app-jwt")).toContain(`GET /repos/${s.github.slug}/installation`);
      expect(app.callsWith("installation-token")).toEqual([]);
      expect(app.callsWith("other")).toEqual([]);
      expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
      expect(s.github.unexpectedRequests).toEqual([]);
      expectContained(s, key);
    },
    180_000,
  );
}

test("the fake GitHub App accepts only its own JWTs and installation tokens", async () => {
  const app = new FakeGitHubApp();
  pulls = new FakeGitHubPulls({
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    headRef: AGENT_BRANCH,
    baseRef: BASE_BRANCH,
    files: [],
    mergeableState: "clean",
    checkRuns: [],
    statuses: [],
  });
  pulls.app = app;
  const { url, slug, token: personalToken } = pulls;
  const now = Math.floor(Date.now() / 1000);
  const jwt = (claims: object = {}, key = app.privateKey) => {
    const segments = [
      { alg: "RS256", typ: "JWT" },
      { iss: app.id, iat: now - 60, exp: now + 300, ...claims },
    ].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"));
    const signed = segments.join(".");
    return `${signed}.${createSign("RSA-SHA256").update(signed).sign(key, "base64url")}`;
  };
  const call = (path: string, bearer: string, method = "GET") =>
    fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${bearer}` } });
  const status = async (path: string, bearer: string) => (await call(path, bearer)).status;

  expect(await status("/app", jwt())).toBe(200);
  expect(await status("/app", jwt({}, new FakeGitHubApp().privateKey))).toBe(401);
  expect(await status("/app", jwt({ iss: app.id + 1 }))).toBe(401);
  expect(await status("/app", jwt({ exp: now - 1 }))).toBe(401);
  expect(await status("/app", jwt({ exp: now + 3600 }))).toBe(401);
  expect(await status("/app", jwt({ iat: now + 3600 }))).toBe(401);
  expect(await status("/app", personalToken)).toBe(401);

  const exchange = `/app/installations/${app.installationId}/access_tokens`;
  const issued = await call(exchange, jwt(), "POST");
  expect(issued.status).toBe(201);
  const { token } = (await issued.json()) as { token: string };
  const pull = `/repos/${slug}/pulls/${pulls.number}`;
  expect(await status(pull, token)).toBe(200);
  expect(await status(pull, jwt())).toBe(401);
  expect(await status(pull, personalToken)).toBe(401);
  expect(await status("/app", token)).toBe(401);
  expect(await status(`/repos/${slug}/installation`, token)).toBe(401);
});
