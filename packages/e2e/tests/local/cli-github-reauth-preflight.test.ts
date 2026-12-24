/**
 * One-shot `devintern <task>` with a stored GitHub connection that needs
 * re-authorization and no other GitHub credential. A direct run has no fleet
 * preflight in front of it, so these cover the task pipeline's own: it must
 * stop before the agent whenever the run needs the connection (a PR, an HTTPS
 * remote, or commits that have no other author), and only then.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { writeGitHubOAuthCredential } from "../../helpers/github-oauth-credential";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import { checkedCommand, command, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";

const cliTest = test.skipIf(!existsSync(cliPath));

const HINT =
  "GitHub authorization expired or was revoked. Run `devintern worker connect github` to authorize again.";

let scenario: GitHubStandaloneScenario | undefined;

afterEachCleanup(() => {
  scenario?.dispose();
  scenario = undefined;
});

interface Case {
  name: string;
  remote: "https" | "ssh";
  flags: string[];
  gitIdentity: boolean;
  stopped: boolean;
}

const cases: Case[] = [
  {
    name: "--create-pr over HTTPS",
    remote: "https",
    flags: ["--create-pr"],
    gitIdentity: true,
    stopped: true,
  },
  {
    name: "--create-pr over SSH",
    remote: "ssh",
    flags: ["--create-pr"],
    gitIdentity: true,
    stopped: true,
  },
  { name: "HTTPS without a PR", remote: "https", flags: [], gitIdentity: true, stopped: true },
  {
    name: "SSH without a PR or a git identity",
    remote: "ssh",
    flags: [],
    gitIdentity: false,
    stopped: true,
  },
  {
    name: "SSH without a PR, with a git identity",
    remote: "ssh",
    flags: [],
    gitIdentity: true,
    stopped: false,
  },
  { name: "--no-git", remote: "https", flags: ["--no-git"], gitIdentity: false, stopped: false },
];

for (const { name, remote, flags, gitIdentity, stopped } of cases) {
  cliTest(
    `stored connection needs re-authorization: ${name} ${stopped ? "stops before" : "reaches"} the agent`,
    async () => {
      const s = (scenario = new GitHubStandaloneScenario());
      await s.open(undefined, { servePull: false });
      if (remote === "ssh") {
        const url = `git@github.com:${s.github.slug}.git`;
        await checkedCommand(["git", "remote", "set-url", "origin", url], s.seed, s.env);
        s.env.GIT_CONFIG_VALUE_3 = url;
      }
      delete s.env.GITHUB_TOKEN;
      if (!gitIdentity) {
        for (const key of [
          "GIT_AUTHOR_NAME",
          "GIT_AUTHOR_EMAIL",
          "GIT_COMMITTER_NAME",
          "GIT_COMMITTER_EMAIL",
        ]) {
          delete s.env[key];
        }
      }
      writeGitHubOAuthCredential(join(s.root, "workspace"), {
        version: 1,
        accessToken: "ghu_e2e_stale",
        userId: 7,
        login: "e2e-revoked",
        clientId: "Iv1.e2e",
        needsReauth: true,
      });
      const task = join(s.root, "e2e-reauth.md");
      writeFileSync(
        task,
        "---\nkey: e2e-reauth\n---\n# Expand the greeting\n\nChange the greeting to Hello, world!\n",
      );
      const branchesBefore = await command(
        [s.gitBin, "--git-dir", s.remote, "for-each-ref"],
        s.root,
        {},
      );

      const result = await s.run(
        [task, ...flags, "--skip-clarity-check", "--skip-comments", "--hook-retries", "0"],
        { E2E_AGENT_MODE: "implement" },
      );
      const output = s.output(result);

      expect(existsSync(s.invocationsPath), output).toBe(!stopped);
      if (stopped) {
        expect(result.exitCode, output).not.toBe(0);
        expect(result.stdout + result.stderr, output).toContain(HINT);
        const branchesAfter = await command(
          [s.gitBin, "--git-dir", s.remote, "for-each-ref"],
          s.root,
          {},
        );
        expect(branchesAfter.stdout, output).toBe(branchesBefore.stdout);
        expect(s.github.created, output).toBeUndefined();
      } else {
        expect(result.exitCode, output).toBe(0);
      }
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}
