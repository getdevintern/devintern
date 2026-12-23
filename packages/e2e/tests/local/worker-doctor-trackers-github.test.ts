/**
 * `devintern worker doctor` tracker checks for GitHub Issues: the **Tracker
 * credentials** row (the token and `GITHUB_REPO` probe) and the **Task query**
 * dry run, against `providers/fake-github-issues.ts`. The token lives only in
 * the workspace `.env`, `gh` is off PATH, and a recording proxy catches any
 * request that tries to leave the machine.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { githubFakeEnvironment } from "../../helpers/github-fake-env";
import { cliPath } from "../../helpers/worker";
import type { WorkerFixture } from "../../helpers/worker";
import {
  DEFAULTS_HINT,
  NOT_READY,
  READY,
  doctorWithout,
  dotenv,
  expectLines,
  randomToken,
  withDoctorWorker,
} from "../../helpers/worker-doctor";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const LABEL = "label:devintern";
const QUERY = `is:open ${LABEL}`;

/** Replace the inherited PATH with `git`, `which` and `bun`, so no `gh` can supply a token. */
function hideGitHubCli(worker: WorkerFixture): void {
  const tools = join(worker.root, "tools");
  mkdirSync(tools);
  for (const name of ["git", "which"]) symlinkSync(Bun.which(name)!, join(tools, name));
  symlinkSync(process.execPath, join(tools, "bun"));
  worker.env.PATH = tools;
  expect(Bun.which("gh", { PATH: worker.env.PATH })).toBeNull();
}

test.skipIf(!existsSync(cliPath))(
  "worker doctor checks the GitHub token and dry-runs the task query, and fails on a wrong or missing token or a rejected query",
  async () => {
    const github = new FakeGitHubIssues(["devintern"]);
    const wrongToken = randomToken("ghp_e2e_wrong");
    const label = "github ([defaults])";
    await withDoctorWorker(
      { prefix: "devintern-e2e-doctor-github-", tracker: "github", taskQuery: QUERY },
      [github],
      async (worker) => {
        hideGitHubCli(worker);
        Object.assign(worker.env, githubFakeEnvironment(github.url));
        const envPath = join(worker.workspaceDir, ".env");
        const writeEnv = (values: Record<string, string>) =>
          writeFileSync(envPath, dotenv({ GITHUB_REPO: github.slug, ...values }), { mode: 0o600 });
        for (const title of ["Ready one", "Ready two"]) {
          github.publish(github.createIssue(title, "Body.", ["devintern"]));
        }
        github.publish(github.createIssue("Decoy", "No label.", []));
        const doctor = () => doctorWithout(worker, [github.token, wrongToken]);
        const searches = () => github.searches(LABEL);

        writeEnv({ GITHUB_TOKEN: github.token });
        const ready = await doctor();
        expect(ready.exitCode, ready.stdout).toBe(0);
        expectLines(ready, [
          `✅ Tracker credentials — ${label}`,
          `✅ Task query — ${label}: 2 tasks match`,
          READY,
        ]);
        expect(searches().map((entry) => entry.status)).toEqual([200]);

        // A token the fake does not know: the probe gets GitHub's 401, no search runs.
        writeEnv({ GITHUB_TOKEN: wrongToken });
        const wrong = await doctor();
        expect(wrong.exitCode, wrong.stdout).toBe(1);
        expectLines(wrong, [
          `❌ Tracker credentials — ${label}: GitHub rejected GITHUB_TOKEN (HTTP 401): the token is invalid, expired, or revoked`,
          "💡 Create a new token:",
          `then replace GITHUB_TOKEN in ${envPath}`,
          `❌ Task query — ${label}: not run (tracker credential check failed)`,
          "Fix the Tracker credentials check above",
          NOT_READY,
        ]);
        expect(wrong.stdout).not.toContain(`✅ Task query`);
        expect(github.requests.at(-1)?.status).toBe(401);
        expect(searches()).toHaveLength(1);

        // No token at all, and no sign-in to offer: the variable is named, nothing is sent.
        const sent = github.requests.length;
        writeEnv({});
        const missing = await doctor();
        expect(missing.exitCode, missing.stdout).toBe(1);
        // Both rows carry the same hint, so each is matched with the line under it.
        const addHint = `\n     💡 Add the missing variables to ${envPath}\n`;
        expectLines(missing, [
          `❌ Tracker credentials — ${label}: missing GITHUB_TOKEN${addHint}`,
          `❌ Task query — ${label}: not run (missing tracker credentials)${addHint}`,
          NOT_READY,
        ]);
        expect(missing.stdout).not.toContain(`✅ Task query`);
        expect(github.requests).toHaveLength(sent);

        // A query GitHub rejects with 422; the credentials still pass.
        writeEnv({ GITHUB_TOKEN: github.token });
        const configPath = join(worker.workspaceDir, "workspace.toml");
        const config = readFileSync(configPath, "utf8");
        writeFileSync(configPath, config.replace(QUERY, `${QUERY} milestone:v1`));
        const rejected = await doctor();
        expect(rejected.exitCode, rejected.stdout).toBe(1);
        expectLines(rejected, [
          `✅ Tracker credentials — ${label}`,
          `❌ Task query — ${label}: GitHub API error (422): `,
          "unsupported qualifier milestone:v1",
          DEFAULTS_HINT,
          NOT_READY,
        ]);
        expect(searches().map((entry) => entry.status)).toEqual([200, 422]);
        expect(github.writes()).toEqual([]);
        expect(github.unexpectedRequests).toEqual([]);
      },
    );
  },
  240_000,
);
