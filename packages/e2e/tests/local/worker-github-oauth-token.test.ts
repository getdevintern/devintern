/**
 * A worker whose only GitHub credential is a stored App user connection
 * (`credentials/github.json`): delivery with the `ghu_` token, a refresh of an
 * expired token through the relay, and a refused refresh. Fully offline; see
 * `helpers/github-oauth-worker.ts` for the fakes and how git's credential is observed.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  githubCredentialPath,
  readGitHubOAuthCredential,
} from "../../helpers/github-oauth-credential";
import {
  fakeGitHubToken,
  tokenDigest,
  withGitHubOAuthWorker,
} from "../../helpers/github-oauth-worker";
import type { GitHubOAuthRun, GitHubOAuthWorker } from "../../helpers/github-oauth-worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** The task was delivered: branch pushed and PR opened, all with `accessToken`. */
function expectDeliveredWith(
  rig: GitHubOAuthWorker,
  { task, run, branch }: GitHubOAuthRun,
  accessToken: string,
): void {
  const { github } = rig;
  expect(task.status, rig.detail()).toBe("done");
  expect(run.status, rig.detail()).toBe("succeeded");
  expect(github.created?.head, rig.detail()).toBe(branch);
  expect(run.pr_url).toBe(github.prUrl);

  expect(github.pullCreatesWith(accessToken), rig.detail()).toBe(1);
  expect(github.requestsWithoutToken(accessToken), rig.detail()).toEqual([]);

  const probes = rig.gitProbes();
  const pushes = probes.filter((probe) => probe.subcommand === "push");
  expect(pushes.length, rig.detail()).toBeGreaterThan(0);
  // Every network git command, the clone and fetches included.
  expect(
    probes.filter((probe) => probe.password !== tokenDigest(accessToken)),
    rig.detail(),
  ).toEqual([]);
}

/** Branch names on the bare remote; a pushed commit would add one. */
function remoteBranches(rig: GitHubOAuthWorker): string[] {
  const result = Bun.spawnSync([
    "git",
    `--git-dir=${rig.worker.remote}`,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
  ]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().split("\n").filter(Boolean);
}

cliTest(
  "a stored user token pushes the branch, opens the PR and names the commit author",
  async () => {
    const accessToken = fakeGitHubToken("ghu");
    const user = { login: "e2e-octocat", id: 583231, name: "E2E Octocat" };
    await withGitHubOAuthWorker({ acceptedToken: accessToken, user }, async (rig) => {
      rig.seedCredential({
        accessToken,
        refreshToken: fakeGitHubToken("ghr"),
        expiresAt: Date.now() + 8 * 60 * 60 * 1000,
      });
      const result = await rig.runTask();
      expectDeliveredWith(rig, result, accessToken);

      const email = "583231+e2e-octocat@users.noreply.github.com";
      expect(await rig.headCommit(result.branch, "%an|%ae|%cn|%ce"), rig.detail()).toBe(
        [user.name, email, user.name, email].join("|"),
      );
      expect(await rig.worker.branchFile(result.branch, "src/greeting.ts")).toContain(
        "Hello, world!",
      );
      // A token far from expiry never touches the relay's token actions.
      expect(rig.refreshRequests).toEqual([]);

      await rig.worker.stop();
      rig.expectNoSecrets(...(await rig.dashboardBodies(result.run.id)));
    });
  },
  180_000,
);

cliTest(
  "a 403 on PR creation points to the App installation, not GITHUB_TOKEN",
  async () => {
    const accessToken = fakeGitHubToken("ghu");
    const user = { login: "e2e-octocat", id: 583231, name: "E2E Octocat" };
    await withGitHubOAuthWorker({ acceptedToken: accessToken, user }, async (rig) => {
      rig.seedCredential({
        accessToken,
        refreshToken: fakeGitHubToken("ghr"),
        expiresAt: Date.now() + 8 * 60 * 60 * 1000,
      });
      rig.github.createResponse = {
        status: 403,
        message: "Resource not accessible by integration",
      };
      const { run } = await rig.runTask();
      expect(run.status, rig.detail()).toBe("failed");
      expect(run.outcome_reason, rig.detail()).toContain(
        "Resource not accessible by integration. The App needs Pull requests: Read and write. " +
          "The DevIntern AI App installation for e2e-org",
      );
      expect(run.outcome_reason, rig.detail()).toContain(
        "https://github.com/settings/installations",
      );
      expect(run.outcome_reason, rig.detail()).not.toContain("GITHUB_TOKEN");
      expect(rig.github.pullCreateAttempts, rig.detail()).toHaveLength(1);
    });
  },
  180_000,
);

describe("an expiring user token is refreshed through the relay before use", () => {
  const cases = [
    { state: "expired", expiresInMs: -60_000 },
    { state: "inside the 15 minute refresh margin", expiresInMs: 5 * 60_000 },
  ];
  for (const { state, expiresInMs } of cases) {
    cliTest(
      `token ${state}`,
      async () => {
        const rotated = {
          accessToken: fakeGitHubToken("ghu"),
          refreshToken: fakeGitHubToken("ghr"),
        };
        const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
        const refreshTokenExpiresAt = Date.now() + 180 * 24 * 60 * 60 * 1000;
        // No profile name, so the author name falls back to the login.
        const user = { login: "e2e-nameless", id: 9919, name: null };
        await withGitHubOAuthWorker(
          {
            acceptedToken: rotated.accessToken,
            user,
            extraSecrets: [rotated.refreshToken],
            refreshAnswer: () => ({ body: { ...rotated, expiresAt, refreshTokenExpiresAt } }),
          },
          async (rig) => {
            const stale = {
              accessToken: fakeGitHubToken("ghu"),
              refreshToken: fakeGitHubToken("ghr"),
              expiresAt: Date.now() + expiresInMs,
            };
            rig.seedCredential(stale);
            const result = await rig.runTask();
            expectDeliveredWith(rig, result, rotated.accessToken);
            expect(rig.github.sawToken(stale.accessToken)).toBe(false);

            // Exactly one request, with exactly these fields: the client secret stays on the relay.
            expect(rig.refreshRequests.length).toBe(1);
            expect(
              Bun.deepEquals(rig.refreshRequests[0], {
                action: "github-oauth-refresh",
                refreshToken: stale.refreshToken,
              }),
              "the relay got the stored refresh token and nothing else",
            ).toBe(true);
            expect(
              rig.relay.connectRequests.filter((r) => r.action === "github-oauth-refresh"),
            ).toEqual([{ authorized: true, status: 200, action: "github-oauth-refresh" }]);

            const stored = readGitHubOAuthCredential(rig.worker.workspaceDir);
            expect(stored.accessToken === rotated.accessToken, "rotated access token stored").toBe(
              true,
            );
            expect(
              stored.refreshToken === rotated.refreshToken,
              "rotated refresh token stored",
            ).toBe(true);
            expect(stored.expiresAt).toBe(expiresAt);
            expect(stored.refreshTokenExpiresAt).toBe(refreshTokenExpiresAt);
            expect(stored.needsReauth).toBeUndefined();
            expect(stored.login).toBe(user.login);
            expect(stored.userId).toBe(user.id);
            expect(statSync(githubCredentialPath(rig.worker.workspaceDir)).mode & 0o777).toBe(
              0o600,
            );

            const email = "9919+e2e-nameless@users.noreply.github.com";
            expect(await rig.headCommit(result.branch, "%an|%ae"), rig.detail()).toBe(
              `${user.login}|${email}`,
            );

            await rig.worker.stop();
            rig.expectNoSecrets(...(await rig.dashboardBodies(result.run.id)));
          },
        );
      },
      180_000,
    );
  }
});

describe("a refused refresh marks the connection for re-authorization", () => {
  for (const code of ["reauth_required", "bad_refresh_token"]) {
    cliTest(
      `relay answers ${code}`,
      async () => {
        const stale = {
          accessToken: fakeGitHubToken("ghu"),
          refreshToken: fakeGitHubToken("ghr"),
          expiresAt: Date.now() - 60_000,
        };
        const user = { login: "e2e-revoked", id: 4040, name: "E2E Revoked" };
        await withGitHubOAuthWorker(
          {
            acceptedToken: fakeGitHubToken("ghu"),
            user,
            refreshAnswer: () => ({ status: 400, body: { error: code } }),
          },
          async (rig) => {
            rig.seedCredential(stale);
            const result = await rig.runTask();

            expect(result.task.status, rig.detail()).toBe("failed");
            expect(result.run.status, rig.detail()).toBe("failed");
            expect(result.run.pr_url).toBeNull();
            expect(rig.github.created).toBeUndefined();
            expect(rig.github.pullCreateAttempts).toEqual([]);

            const stored = readGitHubOAuthCredential(rig.worker.workspaceDir);
            expect(stored.needsReauth, rig.detail()).toBe(true);
            expect(statSync(githubCredentialPath(rig.worker.workspaceDir)).mode & 0o777).toBe(
              0o600,
            );
            // The dead grant is not retried, by this process or a later one.
            expect(rig.refreshRequests.length, rig.detail()).toBe(1);

            // The run stops in preflight: no agent, no commit, and no fallback to
            // another identity or to ambient git credentials.
            expect(rig.worker.agentInvocations(), rig.detail()).toEqual([]);
            expect(remoteBranches(rig), rig.detail()).toEqual([rig.worker.baseBranch]);
            expect(rig.github.requestCount, rig.detail()).toBe(0);
            expect(rig.github.sawToken(stale.accessToken)).toBe(false);
            // No network git command at all: no clone, fetch or push.
            expect(rig.gitProbes(), rig.detail()).toEqual([]);
            expect(rig.worker.logs).toContain("devintern worker connect github");

            const shown = await rig.worker.runCli([
              "worker",
              "runs",
              "show",
              String(result.run.id),
              "--json",
            ]);
            expect(shown.exitCode, rig.detail()).toBe(0);
            const message =
              "GitHub authorization expired or was revoked. Run `devintern worker connect github` to authorize again.";
            expect(shown.stdout, rig.detail()).toContain(message);

            await rig.worker.stop();
            rig.expectNoSecrets(
              shown.stdout,
              shown.stderr,
              ...(await rig.dashboardBodies(result.run.id)),
            );
          },
        );
      },
      180_000,
    );
  }
});
