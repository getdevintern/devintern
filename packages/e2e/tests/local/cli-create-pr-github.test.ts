/**
 * One-shot `devintern <task> --create-pr` against GitHub, offline.
 *
 * The built CLI runs a Markdown task from the seeded checkout, whose
 * `https://github.com/...` origin is mapped to a local bare repository, against
 * the loopback GitHub PR fake, with the deterministic agent. The remote's HEAD
 * is `e2e-base` (not `main`), so the PR base shows how the target was resolved:
 * without `--pr-target-branch` it is the remote's default branch, even when the
 * checkout starts on another branch; with the flag it follows the flag. A
 * `Target branch:` line in the task description wins over both.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import {
  AGENT_BRANCH,
  BASE_BRANCH,
  commitParents,
  revParse,
  SECOND_BRANCH,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";
import { checkedCommand, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";

const cliTest = test.skipIf(!existsSync(cliPath));

const TASK_KEY = "e2e-create-pr";
const FEATURE_BRANCH = `feature/${TASK_KEY}`;

let scenario: GitHubStandaloneScenario | undefined;

afterEachCleanup(() => {
  scenario?.dispose();
  scenario = undefined;
});

for (const { name, startBranch, flags, base } of [
  {
    name: "without --pr-target-branch targets the remote default branch, not the starting branch",
    startBranch: SECOND_BRANCH,
    flags: [],
    base: BASE_BRANCH,
  },
  {
    name: "with --pr-target-branch targets that branch",
    startBranch: BASE_BRANCH,
    flags: ["--pr-target-branch", SECOND_BRANCH],
    base: SECOND_BRANCH,
  },
]) {
  cliTest(
    `--create-pr (GitHub) ${name}`,
    async () => {
      const s = (scenario = new GitHubStandaloneScenario());
      await s.open(undefined, { servePull: false });
      await checkedCommand(["git", "checkout", startBranch], s.seed, s.env);
      const baseHead = revParse(s.gitBin, s.remote, base);
      const task = join(s.root, `${TASK_KEY}.md`);
      writeFileSync(
        task,
        `---\nkey: ${TASK_KEY}\n---\n# Expand the greeting\n\nChange the greeting to Hello, world!\n`,
      );

      const result = await s.run(
        [
          task,
          "--create-pr",
          ...flags,
          "--skip-clarity-check",
          "--skip-comments",
          "--hook-retries",
          "0",
          "--no-update",
        ],
        { E2E_AGENT_MODE: "implement" },
      );
      expect(result.exitCode, s.output(result)).toBe(0);
      expect(result.stdout).toContain(`Pull request created: ${s.github.prUrl}`);

      expect(s.github.writes("POST", `/repos/${s.github.slug}/pulls`)).toHaveLength(1);
      expect(s.github.created).toMatchObject({
        title: `[${TASK_KEY}] Expand the greeting`,
        head: FEATURE_BRANCH,
        base,
      });
      expect(s.github.created?.body).toStartWith(`## Why\n\nTask ${TASK_KEY}: Expand the greeting`);
      // The task branch was cut from the target and pushed with the agent's edit.
      const pushed = revParse(s.gitBin, s.remote, FEATURE_BRANCH);
      expect(commitParents(s.gitBin, s.remote, pushed)).toEqual([baseHead]);
      expect(showFile(s.gitBin, s.remote, FEATURE_BRANCH, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";\n',
      );

      const db = new Database(s.env.WEBHOOK_QUEUE_DB, { readonly: true });
      try {
        expect(db.query("SELECT task_key, status, pr_url FROM runs").all()).toEqual([
          { task_key: TASK_KEY, status: "succeeded", pr_url: s.github.prUrl },
        ]);
        // The size `worker stats` groups by: one line changed.
        expect(db.query("SELECT changed_lines FROM agent_prs").all()).toEqual([
          { changed_lines: 2 },
        ]);
      } finally {
        db.close();
      }
      expect(s.github.unexpectedRequests).toEqual([]);
      expect(s.leaksToken(result)).toBe(false);
      expect(s.filesContainingToken()).toEqual([]);
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}

cliTest(
  "--create-pr (GitHub) titles the PR of a try task without its key",
  async () => {
    const s = (scenario = new GitHubStandaloneScenario());
    await s.open(undefined, { servePull: false });
    const key = "try-1-expand-the-greeting";
    const task = join(s.root, `${key}.md`);
    writeFileSync(
      task,
      "---\nstatus: todo\nsample: devintern-try\n---\n\n# Expand the greeting\n\nChange the greeting to Hello, world!\n",
    );
    const result = await s.run(
      [task, "--create-pr", "--skip-clarity-check", "--hook-retries", "0", "--no-update"],
      { E2E_AGENT_MODE: "implement" },
    );
    expect(result.exitCode, s.output(result)).toBe(0);
    // The branch and the footer still name the key.
    expect(s.github.created).toMatchObject({
      title: "Expand the greeting",
      head: `feature/${key}`,
    });
    const body = s.github.created?.body ?? "";
    expect(body).toStartWith("## Why\n\nExpand the greeting\n");
    expect(body).not.toContain(`Task ${key}`);
    expect(body.trimEnd()).toEndWith(`from ${key}`);
  },
  AGENT_TEST_TIMEOUT_MS,
);

const MISSING_BRANCH = "e2e/no-such-branch";

for (const { name, line, startBranch, flags, base } of [
  {
    name: "Target branch: sets the base branch and the PR target",
    line: `Target branch: ${SECOND_BRANCH}`,
    startBranch: BASE_BRANCH,
    flags: [],
    base: SECOND_BRANCH,
  },
  {
    // The flag names a third branch, so neither it nor the default can pass.
    name: "Target branch: wins over a different --pr-target-branch",
    line: `Target branch: ${SECOND_BRANCH}`,
    startBranch: BASE_BRANCH,
    flags: ["--pr-target-branch", AGENT_BRANCH],
    base: SECOND_BRANCH,
  },
  {
    name: "Base branch: works like Target branch:",
    line: `Base branch: ${SECOND_BRANCH}`,
    startBranch: BASE_BRANCH,
    flags: [],
    base: SECOND_BRANCH,
  },
  {
    name: "PR target: works like Target branch:",
    line: `PR target: ${SECOND_BRANCH}`,
    startBranch: BASE_BRANCH,
    flags: [],
    base: SECOND_BRANCH,
  },
  {
    name: "Target branch: missing on the remote falls back to the default branch",
    line: `Target branch: ${MISSING_BRANCH}`,
    startBranch: SECOND_BRANCH,
    flags: [],
    base: BASE_BRANCH,
  },
]) {
  cliTest(
    `--create-pr (GitHub) ${name}`,
    async () => {
      const s = (scenario = new GitHubStandaloneScenario());
      await s.open(undefined, { servePull: false });
      await checkedCommand(["git", "checkout", startBranch], s.seed, s.env);
      const baseHead = revParse(s.gitBin, s.remote, base);
      const task = join(s.root, `${TASK_KEY}.md`);
      writeFileSync(
        task,
        `---\nkey: ${TASK_KEY}\n---\n# Expand the greeting\n\nChange the greeting to Hello, world!\n\n${line}\n`,
      );

      const result = await s.run(
        [
          task,
          "--create-pr",
          ...flags,
          "--skip-clarity-check",
          "--skip-comments",
          "--hook-retries",
          "0",
          "--no-update",
        ],
        { E2E_AGENT_MODE: "implement" },
      );
      expect(result.exitCode, s.output(result)).toBe(0);
      const warning = `Target branch '${MISSING_BRANCH}' not found on remote, falling back to '${BASE_BRANCH}'`;
      if (line.includes(MISSING_BRANCH)) expect(result.stdout).toContain(warning);
      else expect(result.stdout).not.toContain("not found on remote");

      expect(s.github.writes("POST", `/repos/${s.github.slug}/pulls`)).toHaveLength(1);
      expect(s.github.created).toMatchObject({ head: FEATURE_BRANCH, base });
      // Cut from the named branch, not only proposed into it.
      const pushed = revParse(s.gitBin, s.remote, FEATURE_BRANCH);
      expect(commitParents(s.gitBin, s.remote, pushed)).toEqual([baseHead]);
      expect(showFile(s.gitBin, s.remote, FEATURE_BRANCH, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";\n',
      );
      expect(s.github.unexpectedRequests).toEqual([]);
      expect(s.leaksToken(result)).toBe(false);
      expect(s.filesContainingToken()).toEqual([]);
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}
