/**
 * Confidential tasks keep ticket text out of what gets published, fully offline
 * (docs/code/configuration.md, "Confidential tasks").
 *
 * The built CLI pushes to a local bare remote and talks to the loopback GitHub
 * fake `providers/fake-github-worker-pulls.ts`:
 *
 * - a one-shot batch with a labelled, a title-tagged and an ordinary Markdown
 *   task, asserting on the pushed commits, PR payloads and artifact comment;
 * - worker runs the agent hands back as blocked, which are pushed only when
 *   `GET /repos/:o/:r` reports `private: true`;
 * - the neutral keys `worker add` gives confidential-tagged titles.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { checkedCommand } from "../../helpers/process";
import { cliPrs } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

const ARTIFACT_MARKER = "<!-- devintern:artifacts:v1 -->";
/** From the fake agent's implementation summary, which quotes the work done. */
const AGENT_SUMMARY_TEXT = "The fixture needs a more descriptive greeting.";

const cleanups: Array<{ label: string; run: () => Promise<void> }> = [];
afterEachCleanup(async () => {
  const residue: string[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup.run();
    } catch (error) {
      residue.push(`${cleanup.label}: ${(error as Error).message}`);
    }
  }
  if (residue.length > 0) console.error(`Cleanup left residue:\n${residue.join("\n")}`);
});

async function setup(): Promise<GitHubOfflineWorker> {
  const fixture = new GitHubOfflineWorker();
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  return fixture;
}

/** Full commit messages `branch` adds to the base, newest first, in `gitDir`. */
async function commitMessages(
  fixture: GitHubOfflineWorker,
  gitDir: string,
  branch: string,
): Promise<string[]> {
  const { worker } = fixture;
  const output = await checkedCommand(
    ["git", "--git-dir", gitDir, "log", "--format=%B%x00", `${worker.baseBranch}..${branch}`],
    worker.root,
    worker.env,
  );
  return output
    .split("\0")
    .map((message) => message.trim())
    .filter(Boolean);
}

/** Payloads of every PR the fake was asked to create, in order. */
function createdPulls(fixture: GitHubOfflineWorker) {
  return fixture.github
    .writes("POST", "/pulls")
    .map((request) => request.body as { title: string; body: string; head: string });
}

/** Enqueue through `devintern worker add --json` and return the generated key. */
async function addKey(fixture: GitHubOfflineWorker, title: string): Promise<string> {
  const { worker } = fixture;
  const added = await worker.runAdd([
    "--repo",
    worker.repoName,
    "--title",
    title,
    "--body",
    "Change the greeting to Hello, world! and run bun test.",
    "--json",
  ]);
  expect(added.exitCode, added.stderr).toBe(0);
  return (JSON.parse(added.stdout.trim()) as { taskKey: string }).taskKey;
}

cliTest(
  "confidential Markdown tasks publish neutral commits and PRs without artifacts",
  async () => {
    const fixture = await setup();
    const { worker, github } = fixture;
    await checkedCommand(
      ["git", "remote", "set-url", "origin", `https://github.com/${github.slug}.git`],
      worker.seed,
      worker.env,
    );
    // Publish the auto-review artifact, so its absence on confidential PRs means something.
    const pipeline = join(worker.root, "pipeline.json");
    writeFileSync(
      pipeline,
      JSON.stringify({
        artifacts: {
          publish: {
            destination: "pr-comment",
            select: [{ key: "auto-review", presentation: "inline" }],
          },
        },
      }),
    );

    const labelled = {
      key: "e2e-conf-label",
      frontmatter: ["labels: confidential"],
      title: "Rotate the E2ETITLELABEL signing secret",
      // The agent also commits on its own, quoting the ticket: that must be rewritten.
      body: "E2EPROMPTMARKERLABEL E2ECOMMITQUOTELABEL",
      secrets: ["E2ETITLELABEL", "E2EPROMPTMARKERLABEL", "E2ECOMMITQUOTELABEL"],
    };
    const tagged = {
      key: "e2e-conf-tag",
      frontmatter: [],
      title: "[Security] Patch the E2ETITLETAG traversal",
      body: "E2EPROMPTMARKERTAG",
      secrets: ["E2ETITLETAG", "E2EPROMPTMARKERTAG"],
    };
    // Last, so any artifact comment from a confidential task would precede its own.
    const control = {
      key: "e2e-conf-control",
      frontmatter: [],
      title: "Greet the E2ETITLECONTROL users",
      body: "E2EPROMPTMARKERCONTROL",
    };
    const files = [labelled, tagged, control].map((task) => {
      const path = join(worker.root, `${task.key}.md`);
      const frontmatter = [`key: ${task.key}`, ...task.frontmatter].join("\n");
      writeFileSync(
        path,
        `---\n${frontmatter}\n---\n# ${task.title}\n\nChange the greeting to Hello, world! and run bun test.\n\n${task.body}\n`,
      );
      return path;
    });

    const result = await worker.runCli(
      [
        ...files,
        "--create-pr",
        "--pr-target-branch",
        worker.baseBranch,
        "--skip-clarity-check",
        "--skip-comments",
        "--auto-review",
        "--auto-review-iterations",
        "2",
        "--no-update",
      ],
      { cwd: worker.seed, env: { DEVINTERN_WORKSPACE_PIPELINE_DEFAULT: pipeline } },
    );
    const detail = () =>
      `${result.stdout}\n${result.stderr}`.replaceAll(github.token, "[redacted]").slice(-6000);
    expect(result.exitCode, detail()).toBe(0);

    // The ticket text did reach the agent, so its absence below is DevIntern's doing.
    const seen = worker.agentInvocations().flatMap((run) => run.promptMarkers ?? []);
    for (const task of [labelled, tagged, control]) {
      expect(seen, detail()).toContain(
        `E2EPROMPTMARKER${task.key.split("-").at(-1)!.toUpperCase()}`,
      );
    }

    const pulls = createdPulls(fixture);
    expect(
      pulls.map((pull) => pull.head),
      detail(),
    ).toEqual([labelled, tagged, control].map((task) => `feature/${task.key}`));
    expect((await worker.remoteBranches()).sort()).toEqual(
      [worker.baseBranch, ...pulls.map((pull) => pull.head)].sort(),
    );

    for (const [index, task] of [labelled, tagged].entries()) {
      const neutral = `feat: implement ${task.key}`;
      // The implementation commit and the auto-review fix round.
      expect(await commitMessages(fixture, worker.remote, `feature/${task.key}`), detail()).toEqual(
        [neutral, neutral],
      );
      const pull = pulls[index]!;
      expect(pull.title).toBe(`[${task.key}] Confidential change`);
      expect(pull.body).toContain(`Task ${task.key} is confidential`);
      for (const secret of [...task.secrets, AGENT_SUMMARY_TEXT, ARTIFACT_MARKER]) {
        expect(pull.body).not.toContain(secret);
      }
    }

    expect(
      await commitMessages(fixture, worker.remote, `feature/${control.key}`),
      detail(),
    ).toEqual([
      "fix: address PR review feedback",
      expect.stringContaining(`feat: implement ${control.key} - ${control.title}`),
    ]);
    expect(pulls[2]!.title).toBe(`[${control.key}] ${control.title}`);
    expect(pulls[2]!.body).toContain(AGENT_SUMMARY_TEXT);

    // One artifact comment in the whole run, for the control task's head commit.
    const commentWrites = github.requests.filter(
      (r) => r.method !== "GET" && r.path.includes("/comments"),
    );
    expect(commentWrites, detail()).toHaveLength(1);
    expect(github.comments[0]!.body).toContain(ARTIFACT_MARKER);
    expect(github.comments[0]!.body).toContain(fixture.remoteSha(`feature/${control.key}`)!);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  150_000,
);

cliTest(
  "a blocked confidential run is pushed only when the repository is confirmed private",
  async () => {
    const fixture = await setup();
    const { worker, github } = fixture;
    const detail = () => fixture.detail();
    const bareClone = join(worker.workspaceDir, "repos", `${worker.repoName}.git`);
    const unconfirmed = "the repository could not be confirmed private";
    const cases = [
      { name: "public", repoPrivate: false, why: "confidential task on a public repository" },
      { name: "field omitted", why: unconfirmed },
      { name: "404", repoStatus: 404, why: unconfirmed },
      { name: "403", repoStatus: 403, why: unconfirmed },
      { name: "private", repoPrivate: true },
    ];

    for (const [index, scenario] of cases.entries()) {
      github.repoPrivate = scenario.repoPrivate;
      github.repoStatus = scenario.repoStatus;
      const task = await worker.addTask({
        title: "[Security] Fix the E2ETITLEHOLD token leak",
        body: "Change the greeting to Hello, world! and run bun test. E2EOUTCOMEBLOCKED",
      });
      // The injection-only worker needs queued work before it starts.
      if (index === 0) {
        worker.start();
        await worker.waitForReady();
      }
      const { runs } = await worker.waitForSettled(task.id);
      const label = () => `${scenario.name}: ${runs[0]?.outcome_reason}\n${detail()}`;
      const branch = `feature/${task.task_key}`;
      const neutral = `feat: implement ${task.task_key}`;
      expect(runs[0]?.status, label()).toBe("escalated");

      if (scenario.why) {
        expect(runs[0]?.outcome_reason, label()).toContain(scenario.why);
        expect(runs[0]?.outcome_reason, label()).toContain("was not pushed");
        expect(fixture.remoteSha(branch), label()).toBeUndefined();
        expect(createdPulls(fixture), label()).toEqual([]);
        // The work survives on the local branch, checked out in a kept worktree.
        expect(await commitMessages(fixture, bareClone, branch), label()).toEqual([neutral]);
        const kept = await worker.waitFor("the kept worktree", () =>
          worker
            .taskWorktrees()
            .map((name) => join(worker.workspaceDir, "worktrees", worker.repoName, name))
            .find((path) => runs[0]?.outcome_reason?.includes(path)),
        );
        expect(
          await checkedCommand(["git", "branch", "--show-current"], kept, worker.env),
          label(),
        ).toBe(branch);
      } else {
        expect(runs[0]?.outcome_reason, label()).toContain("blocked: E2E fixture gate failed");
        expect(runs[0]?.outcome_reason, label()).not.toContain("was not pushed");
        expect(await commitMessages(fixture, worker.remote, branch), label()).toEqual([neutral]);
        expect(
          createdPulls(fixture).map((pull) => [pull.head, pull.title]),
          label(),
        ).toEqual([[branch, `[${task.task_key}] Confidential change`]]);
      }
    }
    // Nothing from the held runs reached the remote, even after the later push.
    expect((await worker.remoteBranches()).sort(), detail()).toEqual(
      [worker.baseBranch, "feature/local-task-5"].sort(),
    );
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  240_000,
);

cliTest(
  "worker add gives confidential-tagged titles neutral keys, honoring CONFIDENTIAL_TITLE_TAGS",
  async () => {
    const fixture = await setup();
    const { worker, github } = fixture;
    const detail = () => fixture.detail();

    const keys = [
      await addKey(fixture, "[Security] Fix token leak in E2ETITLEVAULT"),
      await addKey(fixture, "[confidential] Fix session leak in E2ETITLESESSION"),
    ];
    expect(keys).toEqual(["local-task", "local-task-2"]);
    worker.start();
    await worker.waitForReady();
    for (const task of worker.injectedRows()) {
      const settled = await worker.waitForSettled(task.id);
      expect(settled.task.status, detail()).toBe("done");
    }
    const branches = keys.map((key) => `feature/${key}`);
    expect((await worker.remoteBranches()).sort(), detail()).toEqual(
      [worker.baseBranch, ...branches].sort(),
    );
    for (const key of keys) {
      expect(await commitMessages(fixture, worker.remote, `feature/${key}`), detail()).toEqual([
        `feat: implement ${key}`,
      ]);
    }
    const pulls = createdPulls(fixture);
    expect(
      pulls.map((pull) => pull.title),
      detail(),
    ).toEqual(keys.map((key) => `[${key}] Confidential change`));
    expect(JSON.stringify(pulls).toLowerCase()).not.toMatch(/e2etitle|leak/);
    expect(github.unexpectedRequests, detail()).toEqual([]);

    // The agent PR list is as neutral. The fake answers every creation with one PR.
    const { prs } = await cliPrs(worker);
    expect(
      prs.map((pr) => pr.title),
      detail(),
    ).toEqual(["Confidential change"]);

    // The rest only checks keys, so nothing else needs to run.
    await worker.stop();
    const workspaceEnv = join(worker.workspaceDir, ".env");
    writeFileSync(workspaceEnv, "CONFIDENTIAL_TITLE_TAGS=[Embargo]\n");
    expect(await addKey(fixture, "[Embargo] Fix the parser")).toBe("local-task-3");
    // A custom list replaces the default one.
    expect(await addKey(fixture, "[Security] Rename helper")).toBe("local-security-rename-helper");
    writeFileSync(workspaceEnv, "CONFIDENTIAL_TITLE_TAGS=\n");
    expect(await addKey(fixture, "[Security] Tidy helper")).toBe("local-security-tidy-helper");
  },
  150_000,
);
