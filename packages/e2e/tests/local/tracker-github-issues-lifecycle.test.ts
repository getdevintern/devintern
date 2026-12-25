/**
 * One-shot `devintern` runs against GitHub Issues, fully offline: label status
 * transitions, the summary comment, `--query` selection, every issue reference
 * form of `parseGitHubIssueReference`, and closing and reopening.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubIssuesScenario, STATUS } from "../../helpers/github-issues-scenario";
import { IMPLEMENTATION_COMMENT_MARKER } from "../../helpers/tracker-lifecycle";
import { TRACKER_STATUS_SETTINGS, TRACKER_UNRELATED_LABEL } from "../../helpers/tracker-scenario";

const KEEP = TRACKER_UNRELATED_LABEL;
const TRIGGER = "e2e-ready";
const TITLE = "Expand the greeting";
const BODY = "Change the greeting to Hello, world! and run bun test.\n";
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

/** The run comments only its summary: the PR body references the issue. */
function expectDelivered(github: GitHubIssuesScenario["github"], issue: number): void {
  const comments = github.issueComments(issue);
  expect(comments).toHaveLength(1);
  expect(comments[0]!.body).toContain(IMPLEMENTATION_COMMENT_MARKER);
  expect(comments[0]!.body).toContain("Updated src/greeting.ts");
  const body = String(github.pulls[0]!.body);
  expect(body).toContain(`## Why\n\nCloses #${issue}: ${TITLE}`);
  expect(body).toEndWith(`from #${issue}`);
}

const output = (result: { stdout: string; stderr: string }) => `${result.stdout}\n${result.stderr}`;

for (const selector of ["key", "--query"] as const) {
  test.skipIf(!existsSync(cliPath))(
    `built CLI implements a GitHub issue selected by ${selector}, moves its status labels and comments once`,
    async () => {
      const scenario = new GitHubIssuesScenario([KEEP, TRIGGER]);
      const { github, run } = scenario;
      try {
        const decoy = github.createIssue("Decoy", "Untouched.\n", [KEEP, STATUS.todo]);
        const issue = github.createIssue(TITLE, BODY, [KEEP, TRIGGER, STATUS.todo]);
        github.publish(decoy);
        github.publish(issue);
        await scenario.setup(TRACKER_STATUS_SETTINGS);

        const result = await scenario.cli(
          selector === "key" ? { taskRef: String(issue) } : { query: `is:open label:${TRIGGER}` },
        );
        expect(result.exitCode, output(result)).toBe(0);

        // To Do -> In Progress -> In Review; each step adds, then removes.
        const base = [KEEP, TRIGGER];
        expect(github.labelHistory(issue)).toEqual([
          [...base, STATUS.todo, STATUS.inProgress],
          [...base, STATUS.inProgress],
          [...base, STATUS.inProgress, STATUS.inReview],
          [...base, STATUS.inReview],
        ]);
        expect(github.issueState(issue)).toBe("open");
        expectDelivered(github, issue);

        expect(github.labelHistory(decoy)).toEqual([]);
        expect(github.issueComments(decoy)).toEqual([]);
        expect(github.searches(`label:${TRIGGER}`)).toHaveLength(selector === "key" ? 0 : 1);

        expect(await run.remoteSha(`feature/${issue}`)).toBeDefined();
        expect(run.runRecords({ allTasks: true })).toEqual([
          expect.objectContaining({
            task_key: String(issue),
            tracker: "github",
            status: "succeeded",
            pr_url: `https://github.com/${github.slug}/pull/1`,
          }),
        ]);
        expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
        scenario.assertContained();
      } finally {
        scenario.dispose();
      }
    },
    300_000,
  );
}

// Keys are normalised before the run mode is chosen, so `--estimate` proves
// resolution without repeating an implementation per form.
test.skipIf(!existsSync(cliPath))(
  "built CLI resolves `123`, `#123` and issue URLs, but reads `owner/repo#123` as a file path",
  async () => {
    const scenario = new GitHubIssuesScenario();
    const { github, run } = scenario;
    try {
      const createdAt = new Date(Date.now() - TWO_DAYS_MS).toISOString();
      const issue = github.createIssue(TITLE, BODY, [], { createdAt });
      const other = github.createIssue("Another", BODY, [], { createdAt });
      await scenario.setup(TRACKER_STATUS_SETTINGS);
      const resolve = async (taskRef: string, number: number, extraArgs = ["--estimate"]) => {
        const before = github.requests.length;
        const result = await scenario.cli({ taskRef, extraArgs });
        const reads = github.requests
          .slice(before)
          .filter((r) => r.path === `/repos/${github.slug}/issues/${number}`);
        return { exitCode: result.exitCode, text: output(result), reads: reads.length };
      };

      // Observed (unconfirmed intent): `owner/repo#123` contains a slash, so
      // the CLI never normalises it. An implementation run looks for a file.
      for (const taskRef of [`${github.slug}#${issue}`, `other-org/other-repo#${other}`]) {
        const asFile = await resolve(taskRef, issue, []);
        expect(asFile.text).toContain("File not found");
        expect(asFile.reads).toBe(0);
      }
      // `--estimate` reads the issue through the client's parser, then fails on
      // the slash when it writes the prompt file.
      const slug = await resolve(`${github.slug}#${issue}`, issue);
      expect(slug.exitCode, slug.text).not.toBe(0);
      expect(slug.text).toContain("ENOENT");
      expect(slug.reads).toBeGreaterThan(0);
      expect(github.writes()).toEqual([]);
      expect(run.agentInvocations()).toEqual([]);

      for (const taskRef of [
        String(issue),
        `#${issue}`,
        `https://github.com/${github.slug}/issues/${issue}`,
      ]) {
        const resolved = await resolve(taskRef, issue);
        expect(resolved.exitCode, resolved.text).toBe(0);
        expect(resolved.reads).toBeGreaterThan(0);
      }
      // Observed (unconfirmed intent): a URL for another repository keeps only
      // the number, so it reads and writes the GITHUB_REPO issue.
      const foreign = await resolve(
        `https://github.com/other-org/other-repo/issues/${other}`,
        other,
      );
      expect(foreign.exitCode, foreign.text).toBe(0);

      expect(github.issueComments(issue)).toHaveLength(1);
      expect(github.issueComments(other)).toHaveLength(1);
      expect(github.writes().map((r) => r.path)).toEqual(
        [issue, other].map((number) => `/repos/${github.slug}/issues/${number}/comments`),
      );
      scenario.assertContained();
    } finally {
      scenario.dispose();
    }
  },
  300_000,
);

test.skipIf(!existsSync(cliPath))(
  "built CLI rejects an unparseable GitHub issue reference without writing",
  async () => {
    const scenario = new GitHubIssuesScenario();
    const { github, run } = scenario;
    try {
      const issue = github.createIssue(TITLE, BODY, [STATUS.todo]);
      await scenario.setup(TRACKER_STATUS_SETTINGS);
      const pullUrl = `https://github.com/${github.slug}/pull/${issue}`;
      for (const [taskRef, message] of [
        // A bare word is refused as a mistyped command, before the tracker is called.
        ["abc", '"abc" is not a command or a github task key'],
        [pullUrl, `Invalid GitHub issue reference: "${pullUrl}"`],
      ] as const) {
        const result = await scenario.cli({ taskRef });
        expect(result.exitCode, output(result)).not.toBe(0);
        expect(output(result)).toContain(message);
      }
      expect(github.writes()).toEqual([]);
      expect(run.agentInvocations()).toEqual([]);
      scenario.assertContained();
    } finally {
      scenario.dispose();
    }
  },
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "built CLI closes the GitHub issue when the PR status is Done",
  async () => {
    const scenario = new GitHubIssuesScenario([KEEP]);
    const { github } = scenario;
    try {
      const issue = github.createIssue(TITLE, BODY, [KEEP, STATUS.todo]);
      await scenario.setup({ ...TRACKER_STATUS_SETTINGS, prStatus: "Done" });
      const result = await scenario.cli({ taskRef: String(issue) });
      expect(result.exitCode, output(result)).toBe(0);
      expect(output(result)).toContain("Transitioning " + issue + " to 'Done'");

      expect(github.issueState(issue)).toBe("closed");
      expect(
        github.writes().filter((r) => r.path === `/repos/${github.slug}/issues/${issue}`),
      ).toEqual([expect.objectContaining({ method: "PATCH", status: 200 })]);
      // Observed (unconfirmed intent): closing leaves the In Progress label on.
      expect(github.labelHistory(issue).at(-1)).toEqual([KEEP, STATUS.inProgress]);
      expectDelivered(github, issue);
      scenario.assertContained();
    } finally {
      scenario.dispose();
    }
  },
  300_000,
);

test.skipIf(!existsSync(cliPath))(
  "built CLI implements an already closed GitHub issue and reopens it",
  async () => {
    const scenario = new GitHubIssuesScenario([KEEP]);
    const { github, run } = scenario;
    try {
      const issue = github.createIssue(TITLE, BODY, [KEEP], { state: "closed" });
      await scenario.setup(TRACKER_STATUS_SETTINGS);
      const result = await scenario.cli({ taskRef: String(issue) });
      expect(result.exitCode, output(result)).toBe(0);

      // Observed (unconfirmed intent): no refusal; the first move to an active
      // status reopens the issue.
      expect(github.issueState(issue)).toBe("open");
      expect(github.labelHistory(issue).at(-1)).toEqual([KEEP, STATUS.inReview]);
      expect(
        github.writes().filter((r) => r.path === `/repos/${github.slug}/issues/${issue}`),
      ).toEqual([expect.objectContaining({ method: "PATCH", status: 200 })]);
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
      expect(run.runRecords({ allTasks: true })[0]).toMatchObject({ status: "succeeded" });
      scenario.assertContained();
    } finally {
      scenario.dispose();
    }
  },
  300_000,
);
