/**
 * `devintern worker doctor` PR-permission probe against a loopback GitHub
 * (`packages/code/src/lib/observability/repo-pr-probe.ts`).
 *
 * The workspace's repo is `https://github.com/e2e-org/fixture.git`, mapped by a
 * `git` wrapper onto a local bare remote, with GITHUB_TOKEN in the workspace
 * `.env` and `https://api.github.com` redirected to
 * `providers/fake-github-worker-pulls.ts`. Only the answer to the probe's
 * `POST /repos/:o/:r/pulls` (an intentionally invalid body) varies: 422 passes,
 * a credential-denying 403 fails the repository check, and anything else is
 * reported without failing the doctor.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** The write-access fix; reading and pushing work, so the remote URL is not in doubt. */
const WRITE_HINT =
  "Give GITHUB_TOKEN write access to the repository: for a fine-grained token, set " +
  "Contents, Pull requests, and Issues set to Read and write";

const fixtures: GitHubOfflineWorker[] = [];
afterEachCleanup(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
});

/** Run doctor with the token read from the workspace `.env` only. */
async function doctor(probe: { status: number; message: string } | undefined, args: string[] = []) {
  const fixture = new GitHubOfflineWorker();
  fixtures.push(fixture);
  await fixture.setup();
  const { worker, github } = fixture;
  github.probeResponse = probe;
  delete worker.env.GITHUB_TOKEN;
  writeFileSync(join(worker.workspaceDir, ".env"), `GITHUB_TOKEN=${github.token}\n`, {
    mode: 0o600,
  });
  const result = await worker.runCli(["worker", "doctor", ...args]);
  const output = `${result.stdout}\n${result.stderr}`;
  const label = `${output}\nrequests: ${JSON.stringify(github.requests)}`;
  for (const secret of [github.token, encodeURIComponent(github.token)]) {
    expect(output).not.toContain(secret);
  }
  // The probe is deliberately invalid: it must never carry head/base, and it creates nothing.
  expect(github.pullProbes, label).toHaveLength(1);
  expect(github.pullProbes[0], label).not.toHaveProperty("head");
  expect(github.pullProbes[0], label).not.toHaveProperty("base");
  expect(github.pullCreateAttempts, label).toEqual([]);
  expect(github.created, label).toBeUndefined();
  expect(github.unexpectedRequests, label).toEqual([]);
  return { result, label, worker };
}

cliTest("worker doctor passes the repository check when the PR probe is answered 422", async () => {
  const { result, label } = await doctor(undefined);
  expect(result.exitCode, label).toBe(0);
  expect(result.stdout, label).toContain("pull requests allowed");
  expect(result.stdout, label).not.toContain("❌");
});

cliTest("worker doctor fails and names Pull requests: Read and write on a 403 denial", async () => {
  const { result, label } = await doctor({
    status: 403,
    message: "Resource not accessible by personal access token",
  });
  expect(result.exitCode, label).toBe(1);
  expect(result.stdout, label).toContain("❌ Repository access");
  expect(result.stdout, label).toContain("cannot open pull requests");
  expect(result.stdout, label).toContain("Pull requests: Read and write");
  expect(result.stdout, label).toContain("Resource not accessible by personal access token");
  expect(result.stdout, label).toContain(WRITE_HINT);
  expect(result.stdout, label).not.toContain("Check the remote URL");
  expect(result.stdout, label).toContain(
    "❌ Not ready — the worker would sit idle or fail. Fix the checks above.",
  );
});

cliTest("worker doctor --json carries the failing repository check", async () => {
  const { result, label } = await doctor(
    { status: 403, message: "Resource not accessible by personal access token" },
    ["--json"],
  );
  expect(result.exitCode, label).toBe(1);
  const document = JSON.parse(result.stdout);
  expect(document, label).toMatchObject({ schema: "devintern.worker-doctor", result: "failure" });
  const repo = document.checks.find((check: { name: string }) => check.name === "repo");
  expect(repo, label).toMatchObject({ status: "fail" });
  expect(JSON.stringify(repo), label).toContain("Pull requests: Read and write");
  expect(repo.hint, label).toStartWith(WRITE_HINT);
  expect(result.stdout, label).not.toContain("Check the remote URL");
});

for (const probe of [
  { name: "404", status: 404, message: "Not Found" },
  { name: "500", status: 500, message: "Server Error" },
  { name: "a non-credential 403", status: 403, message: "Repository was archived" },
]) {
  cliTest(
    `worker doctor reports an unverified PR permission without failing on ${probe.name}`,
    async () => {
      const { result, label } = await doctor(probe);
      expect(result.exitCode, label).toBe(0);
      expect(result.stdout, label).toContain("pull requests not verified");
      expect(result.stdout, label).toContain(`GitHub API ${probe.status}`);
      expect(result.stdout, label).not.toContain("❌");
    },
  );
}
