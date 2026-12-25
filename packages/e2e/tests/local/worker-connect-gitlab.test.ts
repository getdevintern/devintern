/**
 * `devintern worker connect gitlab`, fully offline: connect, rotate, refuse,
 * and `--disconnect`.
 *
 * The built CLI runs in `ConnectFixture`. GitLab is `FakeGitLabHooks`, which
 * starts with one hook the user made; the relay's GitLab registration actions
 * are scripted here. Both write to one timeline, so the order across the two
 * services can be asserted.
 */
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { withConnectFixture } from "../../helpers/connect-fixture";
import type { ConnectFixture, ConnectProvider } from "../../helpers/connect-fixture";
import { FAKE_RELAY_WORKER_ID } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import type { CommandResult } from "../../helpers/process";
import { FakeGitLabHooks, NO_NOTES_MESSAGE } from "../../providers/fake-gitlab-hooks";

const cliTest = test.skipIf(!existsSync(cliPath));

const PROJECT_PATH = "e2e-group/widgets";
const PROJECT_ROUTE = `GET /projects/${encodeURIComponent(PROJECT_PATH)}`;
const HOOKS_ROUTE = "/projects/4242/hooks";
const DEVELOPER = 30;
const MAINTAINER = 40;

interface Registration {
  registrationId: string;
  ingestUrl: string;
  signingToken: string;
  legacySecret: string;
}

/** A GitLab project plus the relay's side of its registration. */
class GitLabConnect implements ConnectProvider {
  /** GitLab requests and relay registration actions, in arrival order. */
  readonly timeline: string[] = [];
  readonly begun: Registration[] = [];
  /** Bodies of the registration actions, in order. */
  readonly relayBodies: Array<Record<string, unknown>> = [];
  readonly gitlab: FakeGitLabHooks;
  readonly env: Record<string, string>;
  readonly secrets: string[];

  constructor(version = "19.1.0") {
    const adminToken = `glpat-e2e-admin/${crypto.randomUUID()}+=`;
    const codeHostToken = `glpat-e2e-code-host/${crypto.randomUUID()}+=`;
    this.gitlab = new FakeGitLabHooks({
      version,
      projectPath: PROJECT_PATH,
      tokens: { [adminToken]: MAINTAINER, [codeHostToken]: DEVELOPER },
      onRequest: (request) => this.timeline.push(request),
    });
    this.secrets = [adminToken, codeHostToken];
    this.env = {
      DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
      GITLAB_CODE_HOST_URL: this.gitlab.url,
      GITLAB_CODE_HOST_TOKEN: codeHostToken,
      GITLAB_WEBHOOK_ADMIN_TOKEN: adminToken,
    };
  }

  get unexpectedRequests(): string[] {
    return this.gitlab.unexpectedRequests;
  }

  /** Relay registration of the only project, as an activated route reports it. */
  registration(registrationId: string, hookId: number) {
    return {
      provider: "gitlab",
      instanceUrl: this.gitlab.url,
      projectId: String(this.gitlab.projectId),
      projectPath: PROJECT_PATH,
      registrationId,
      status: "active",
      hookId,
      activatedAt: 1,
      ownerWorkerId: FAKE_RELAY_WORKER_ID,
    };
  }

  connectActions = (action: string, body: Record<string, unknown>) => {
    if (!action.endsWith("-gitlab-registration")) return undefined;
    this.timeline.push(`relay ${action}`);
    this.relayBodies.push(body);
    if (action === "begin-gitlab-registration") {
      const begun: Registration = {
        registrationId: crypto.randomUUID(),
        // Never contacted: the fake GitLab only answers a hook test.
        ingestUrl: `https://relay.example.invalid/ingest/gitlab/${randomBytes(32).toString("hex")}`,
        signingToken: `whsec_${randomBytes(32).toString("base64")}`,
        legacySecret: `e2e-legacy/${crypto.randomUUID()}+=`,
      };
      this.begun.push(begun);
      this.secrets.push(begun.signingToken, begun.legacySecret);
      return { body: { ...begun, expiresAt: Date.now() + 600_000 } };
    }
    const known = this.begun.find((item) => item.registrationId === body.registrationId);
    if (!known) return { status: 404, body: { error: "unknown registration" } };
    if (action === "remove-gitlab-registration") {
      return { body: { removed: true, registrations: [] } };
    }
    return { body: { registration: this.registration(known.registrationId, Number(body.hookId)) } };
  };

  stop(): void {
    this.gitlab.stop();
  }
}

type GitLabFixture = ConnectFixture<GitLabConnect>;

/** Run `body` with the project in the workspace, then prove the user's hook is unchanged. */
function withGitLab(
  body: (fixture: GitLabFixture, provider: GitLabConnect) => Promise<void>,
  version?: string,
): Promise<void> {
  const provider = new GitLabConnect(version);
  const { gitlab } = provider;
  const [userHook] = gitlab.listHooks();
  return withConnectFixture(provider, async (fixture) => {
    appendFileSync(
      join(fixture.workspaceDir, "workspace.toml"),
      `\n[[repos]]\nname = "widgets"\nremote = "${gitlab.url}/${PROJECT_PATH}.git"\ndefault_branch = "main"\n`,
    );
    await body(fixture, provider);
    expect(gitlab.listHooks()[0]).toEqual(userHook!);
    expect(gitlab.hookWrites.filter(({ hookId }) => hookId === userHook!.id)).toEqual([]);
  });
}

/** Exit 0, and return the managed hook: the only one besides the user's. */
function expectConnected(provider: GitLabConnect, result: CommandResult, signing: string) {
  expect(result.exitCode, "worker connect gitlab failed").toBe(0);
  const [, hook, ...others] = provider.gitlab.listHooks();
  expect(others).toEqual([]);
  expect(hook).toMatchObject({
    url: provider.begun.at(-1)!.ingestUrl,
    note_events: true,
    merge_requests_events: true,
    pipeline_events: true,
  });
  expect(result.stdout).toContain(`✅ Connected ${PROJECT_PATH} to the relay`);
  expect(result.stdout).toContain(`GitLab hook ${hook!.id} verified with ${signing}.`);
  expect(result.stdout).toContain("Polling remains enabled as a fallback.");
  return hook!;
}

/** `relay.json` holds exactly this activated route, once. */
function expectStoredRoute(fixture: GitLabFixture, registrationId: string, hookId: number): void {
  const { gitlab } = fixture.tracker;
  const state = fixture.relayState();
  const projectId = String(gitlab.projectId);
  expect(state.gitlabRepositories).toEqual([
    {
      instanceUrl: gitlab.url,
      projectId,
      projectPath: PROJECT_PATH,
      hookId,
      registrationId,
      connectedAt: expect.any(String),
    },
  ]);
  const key = `gitlab:${gitlab.url}:${projectId}`;
  expect(state.registrations).toEqual([
    expect.objectContaining({ kind: "code-host", key, registrationId, hookId, status: "active" }),
  ]);
  expect(state.worker).toMatchObject({ owned: [{ kind: "code-host", key }] });
}

cliTest(
  "worker connect gitlab installs one signed hook, and a second run rotates that hook",
  () =>
    withGitLab(async (fixture, provider) => {
      const { gitlab, timeline, begun, relayBodies } = provider;
      const first = await fixture.connect("gitlab");

      const hook = expectConnected(provider, first, "Standard Webhook signing");
      expect(timeline).toEqual([
        PROJECT_ROUTE,
        "relay begin-gitlab-registration",
        "GET /version",
        `POST ${HOOKS_ROUTE}`,
        `POST ${HOOKS_ROUTE}/${hook.id}/test/note_events`,
        "relay complete-gitlab-registration",
      ]);
      const begin = {
        action: "begin-gitlab-registration",
        instanceUrl: gitlab.url,
        projectId: String(gitlab.projectId),
        projectPath: PROJECT_PATH,
        workerId: FAKE_RELAY_WORKER_ID,
      };
      const complete = (index: number) => ({
        action: "complete-gitlab-registration",
        registrationId: begun[index]!.registrationId,
        hookId: hook.id,
        workerId: FAKE_RELAY_WORKER_ID,
      });
      expect(relayBodies).toEqual([begin, complete(0)]);
      const credentials = (index: number) => ({
        token: begun[index]!.legacySecret,
        signing_token: begun[index]!.signingToken,
      });
      expect(gitlab.hasCredentials(hook.id, credentials(0))).toBe(true);
      expectStoredRoute(fixture, begun[0]!.registrationId, hook.id);
      fixture.expectContained(first);

      timeline.length = 0;
      const second = await fixture.connect("gitlab");

      expect(expectConnected(provider, second, "Standard Webhook signing").id).toBe(hook.id);
      expect(timeline).toEqual([
        PROJECT_ROUTE,
        "relay begin-gitlab-registration",
        "GET /version",
        `GET ${HOOKS_ROUTE}/${hook.id}`,
        `PUT ${HOOKS_ROUTE}/${hook.id}`,
        `POST ${HOOKS_ROUTE}/${hook.id}/test/note_events`,
        "relay complete-gitlab-registration",
      ]);
      expect(relayBodies.slice(2)).toEqual([begin, complete(1)]);
      expect(gitlab.hookWrites.map(({ method, hookId }) => [method, hookId])).toEqual([
        ["POST", hook.id],
        ["PUT", hook.id],
      ]);
      expect(gitlab.hasCredentials(hook.id, credentials(1))).toBe(true);
      expectStoredRoute(fixture, begun[1]!.registrationId, hook.id);
      fixture.expectConnectActions(
        "issue-token",
        ...relayBodies.map((body) => String(body.action)),
      );
      fixture.expectContained(second);
    }),
  60_000,
);

cliTest(
  "worker connect gitlab uses the legacy secret token before GitLab 19 and says so",
  () =>
    withGitLab(async (fixture, provider) => {
      const result = await fixture.connect("gitlab");

      const hook = expectConnected(provider, result, "legacy secret-token authentication");
      const [begun] = provider.begun;
      expect(provider.gitlab.hookWrites).toHaveLength(1);
      expect(provider.gitlab.hasCredentials(hook.id, { token: begun!.legacySecret })).toBe(true);
      expectStoredRoute(fixture, begun!.registrationId, hook.id);
      fixture.expectContained(result);
    }, "18.8.0"),
  60_000,
);

/** Exit 1 with this reason, polling reported as still on, and no route stored or completed. */
function expectRefused(fixture: GitLabFixture, result: CommandResult, reason: string): void {
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(`❌ GitLab relay connect failed: ${reason}`);
  expect(result.stderr).toContain("Polling remains enabled; fix access or connectivity and retry.");
  expect(result.stdout).not.toContain("✅");
  expect(fixture.tracker.timeline).not.toContain("relay complete-gitlab-registration");
  const state = fixture.relayState();
  expect(state.gitlabRepositories).toBeUndefined();
  expect(state.registrations).toEqual([]);
  fixture.expectContained(result);
}

cliTest(
  "worker connect gitlab with a token below Maintainer creates no hook and no registration",
  () =>
    withGitLab(async (fixture, { gitlab, timeline }) => {
      // Falls back to the code-host token, which only has Developer access.
      delete fixture.env.GITLAB_WEBHOOK_ADMIN_TOKEN;

      const result = await fixture.connect("gitlab");

      expectRefused(
        fixture,
        result,
        `GitLab project hooks require Maintainer or Owner access for ${PROJECT_PATH}. ` +
          "Set GITLAB_WEBHOOK_ADMIN_TOKEN to a token with that access; polling remains enabled.",
      );
      expect(timeline).toEqual([PROJECT_ROUTE]);
      expect(gitlab.hookWrites).toEqual([]);
      fixture.expectConnectActions("issue-token");
    }),
  60_000,
);

cliTest(
  "worker connect gitlab does not complete the registration when the hook test fails",
  () =>
    withGitLab(async (fixture, { gitlab, timeline }) => {
      gitlab.failHookTests = true;

      const result = await fixture.connect("gitlab");

      expectRefused(fixture, result, `GitLab hook test failed: ${NO_NOTES_MESSAGE}`);
      // What becomes of the hook just created is not pinned: see the coverage row.
      const hookId = gitlab.hookWrites[0]!.hookId;
      expect(timeline.slice(0, 5)).toEqual([
        PROJECT_ROUTE,
        "relay begin-gitlab-registration",
        "GET /version",
        `POST ${HOOKS_ROUTE}`,
        `POST ${HOOKS_ROUTE}/${hookId}/test/note_events`,
      ]);
    }),
  60_000,
);

for (const alreadyGone of [false, true]) {
  cliTest(
    `worker connect gitlab --disconnect ${alreadyGone ? "finishes when the managed hook is already gone" : "removes only the managed hook and its route"}`,
    () =>
      withGitLab(async (fixture, provider) => {
        const { gitlab, timeline, begun, relayBodies } = provider;
        const hook = expectConnected(
          provider,
          await fixture.connect("gitlab"),
          "Standard Webhook signing",
        );
        if (alreadyGone) gitlab.removeHook(hook.id);
        gitlab.hookWrites.length = 0;
        timeline.length = 0;

        const result = await fixture.connect("gitlab", "--disconnect");

        expect(result.exitCode, "worker connect gitlab --disconnect failed").toBe(0);
        expect(result.stdout).toContain(
          `✅ Disconnected ${PROJECT_PATH} from the relay; polling remains enabled.`,
        );
        expect(timeline).toEqual([
          PROJECT_ROUTE,
          `DELETE ${HOOKS_ROUTE}/${hook.id}`,
          "relay remove-gitlab-registration",
        ]);
        expect(gitlab.hookWrites).toEqual(
          alreadyGone ? [] : [{ method: "DELETE", hookId: hook.id }],
        );
        expect(gitlab.listHooks()).toHaveLength(1);
        expect(relayBodies.at(-1)).toEqual({
          action: "remove-gitlab-registration",
          registrationId: begun[0]!.registrationId,
        });
        const state = fixture.relayState();
        expect(state.gitlabRepositories).toEqual([]);
        expect(state.registrations).toEqual([]);
        expect(state.worker).toMatchObject({ owned: [] });
        fixture.expectContained(result);
      }),
    60_000,
  );
}
