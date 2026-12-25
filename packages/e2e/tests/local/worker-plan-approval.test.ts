/**
 * `plan_approval = "always"`: a polled GitHub issue gets a plan first and is
 * implemented only after a person approved it. A refusing recording proxy sits
 * in front of every non-loopback request.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DashboardFixture, dashboardWriteHeaders } from "../../helpers/dashboard";
import { wireGitHubWorker } from "../../helpers/github-worker-wiring";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  countOccurrences,
  redactSecrets,
  releaseAll,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const STATUS = { todo: "Todo", inProgress: "In Progress", review: "In Review" } as const;
const TRIGGER = "e2e-ready";
const WAITING = "plan waits for approval on the ticket";
const POSTED = 'plan posted; waiting for "approve" on the ticket';

interface Scenario {
  github: FakeGitHubIssues;
  worker: WorkerFixture;
  number: number;
  key: string;
  plans: () => string[];
  waitForTicks: () => Promise<void>;
  /** Everything any agent run was given. */
  prompts: () => string;
  /** Prompt of the implementation run; empty before one started. */
  implementationPrompt: () => string;
  detail: () => string;
}

/** Start a worker on one published issue and wait for its first plan. */
async function withPlannedIssue(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const github = new FakeGitHubIssues([...Object.values(STATUS), TRIGGER]);
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    const w = new WorkerFixture({
      tracker: "github",
      rootPrefix: "devintern-e2e-worker-plan-approval-",
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [
        `task_query = "is:open label:${TRIGGER}"`,
        "poll_interval = 1",
        'plan_approval = "always"',
        "",
        `[trackers.github.projects."${github.slug}"]`,
        `todo_status = "${STATUS.todo}"`,
        `in_progress_status = "${STATUS.inProgress}"`,
        `pr_status = "${STATUS.review}"`,
      ].join("\n"),
      env: {
        GITHUB_REPO: github.slug,
        GITHUB_STATUS_LABELS: Object.values(STATUS).join(","),
        ...proxyEnvironment(proxy.url),
      },
    });
    worker = w;
    const number = github.createIssue(
      "Expand the greeting",
      "Change the greeting to Hello, world! and run bun test.",
      [TRIGGER, STATUS.todo],
    );
    const key = String(number);
    github.publish(number);
    await w.prepare();
    wireGitHubWorker(w, github);
    const promptFile = join(w.root, "agent-prompts.txt");
    writeFileSync(promptFile, "");
    w.env.E2E_AGENT_PROMPT_FILE = promptFile;

    const plans = () =>
      github
        .issueComments(number)
        .map((comment) => comment.body)
        .filter((text) => text.startsWith("## Plan for approval"));
    const detail = () =>
      redactSecrets(
        [
          `comments: ${JSON.stringify(github.issueComments(number))}`,
          `labels: ${JSON.stringify(github.issueLabels(number))}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          w.tail(),
        ].join("\n"),
        [github.token],
      );
    w.start();
    await w.waitForReady();
    await w.waitFor(
      "the first plan's run to end",
      () => (w.runRecords(key)[0]?.status === "escalated" ? true : undefined),
      90_000,
    );
    await body({
      github,
      worker: w,
      number,
      key,
      plans,
      waitForTicks: () =>
        waitForPollTicks(
          w,
          () => github.searches(`label:${TRIGGER}`),
          (request) => !request.query.includes("updated:>="),
          3,
        ),
      prompts: () => readFileSync(promptFile, "utf8"),
      implementationPrompt: () => {
        const text = readFileSync(promptFile, "utf8");
        const start = text.lastIndexOf("## Approved Plan");
        return start === -1 ? "" : text.slice(start);
      },
      detail,
    });

    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
    const posted = github.issueComments(number).map((comment) => comment.body);
    expect(tokenResidue(w, [github.token], posted), "credential residue").toEqual([]);
    expect(w.running, detail()).toBe(true);
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake GitHub server", () => github.stop()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      [github.token],
    );
  }
  if (failure) throw failure;
}

/** The issue has `count` plans and nothing of an implementation, now and over later polls. */
async function assertWaits(s: Scenario, count: number): Promise<void> {
  const check = () => {
    expect(s.plans(), s.detail()).toHaveLength(count);
    expect(
      s.worker.runRecords(s.key).map((run) => [run.status, run.outcome_reason, run.outcome_class]),
      s.detail(),
    ).toEqual(Array.from({ length: count }, () => ["escalated", WAITING, "review_hold"]));
    expect(
      s.worker.agentInvocations().map((call) => call.mode),
      s.detail(),
    ).toEqual(Array.from({ length: count }, () => "plan"));
    expect(s.github.issueLabels(s.number).sort(), s.detail()).toEqual(
      [TRIGGER, STATUS.todo].sort(),
    );
    expect(s.github.pulls, s.detail()).toEqual([]);
    expect(countOccurrences(s.worker.logs, `${s.key}: ${POSTED}`), s.detail()).toBe(count);
  };
  check();
  const writes = s.github.writes().length;
  await s.waitForTicks();
  check();
  expect(s.github.writes(), s.detail()).toHaveLength(writes);
  expect(await s.worker.remoteBranches(), s.detail()).toEqual(["e2e-base"]);
}

/** Answer `approve` and wait for the one pull request it leads to. */
async function approveAndDeliver(s: Scenario, comment: string, plans: number): Promise<void> {
  s.github.addComment(s.number, "ada", comment);
  await s.worker.waitForOutput(
    new RegExp(`\\[poll:github\\] ${s.key} completed`),
    90_000,
    "the approved issue to complete",
  );
  expect(s.plans(), s.detail()).toHaveLength(plans);
  // A plan run is not a failed attempt at the task.
  expect(s.prompts(), s.detail()).not.toContain("A previous attempt was reported incomplete");
  // The plan runs left no branch behind that would push this one to `-attempt-2`.
  expect(
    s.github.pulls.map((pull) => pull.head.ref),
    s.detail(),
  ).toEqual([`feature/${s.key}`]);
  expect(
    s.worker.runRecords(s.key).map((run) => run.status),
    s.detail(),
  ).toEqual([...Array.from({ length: plans }, () => "escalated"), "succeeded"]);
  expect(s.github.issueLabels(s.number).sort(), s.detail()).toEqual(
    [TRIGGER, STATUS.review].sort(),
  );
}

/** The one pull request shows the approved plan right after Why. */
function assertPlanInPullRequest(s: Scenario, plan: string, deviations: string): void {
  const text = String(s.github.pulls[0]?.body);
  const headings = text.split("\n").filter((line) => line.startsWith("## "));
  expect(headings.slice(0, 3), s.detail()).toEqual([
    "## Why",
    "## Approved plan",
    "## What changed",
  ]);
  expect(headings, s.detail()).toHaveLength(7);
  const section = text.slice(text.indexOf("## Approved plan"), text.indexOf("## What changed"));
  expect(section, s.detail()).toMatch(/\n\nApproved by ada on the ticket on \d{4}-\d{2}-\d{2}\. /);
  expect(section, s.detail()).toContain(`. ${deviations}\n\n<details>\n`);
  expect(section, s.detail()).toContain(`1. ${plan} edit the greeting`);
  expect(section.trimEnd(), s.detail()).toEndWith("\n\n</details>");
  expect(section.split("</details>"), s.detail()).toHaveLength(2);
}

test.skipIf(!existsSync(cliPath))(
  "an issue is implemented only after its plan was approved, with the plan in the prompt",
  async () => {
    await withPlannedIssue(async (s) => {
      expect(s.plans()[0], s.detail()).toContain("E2EPLANFIRST");
      expect(s.plans()[0], s.detail()).toContain("**Decisions to check:** Keep the export name");
      await assertWaits(s, 1);
      await approveAndDeliver(s, "Approve!\n\nE2EREMARK keep it short. E2EPLANDEVIATION", 1);
      const prompt = s.implementationPrompt();
      expect(prompt, s.detail()).toContain("E2EPLANFIRST");
      expect(prompt, s.detail()).toContain("E2EREMARK keep it short.");
      expect(prompt, s.detail()).toContain("Deviations from the approved plan");
      assertPlanInPullRequest(
        s,
        "E2EPLANFIRST",
        "**1 deviation from the plan.**\n\n- Step 1: E2EDEVIATED, because the fixture says so. <\u200b/details> @\u200bada",
      );
    });
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "feedback gets a second plan, and approve then implements the second",
  async () => {
    await withPlannedIssue(async (s) => {
      s.github.addComment(s.number, "ada", "approve, but E2EPLANFEEDBACKONE first");
      await s.worker.waitFor(
        "the second plan's run to end",
        () =>
          s.worker.runRecords(s.key).filter((run) => run.status === "escalated").length === 2
            ? true
            : undefined,
        90_000,
      );
      expect(s.plans()[1], s.detail()).toContain(
        "## Plan for approval\n\n**Changed since the last plan:** Follows E2EPLANFEEDBACKONE.",
      );
      expect(s.plans()[1], s.detail()).toContain("E2EPLANSECOND");
      await assertWaits(s, 2);
      await approveAndDeliver(s, "lgtm", 2);
      const prompt = s.implementationPrompt();
      expect(prompt, s.detail()).toContain("E2EPLANSECOND");
      expect(prompt, s.detail()).not.toContain("E2EPLANFIRST");
      assertPlanInPullRequest(s, "E2EPLANSECOND", "No deviations reported.");
    });
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "Retry in the standalone dashboard does not implement an unanswered plan",
  async () => {
    await withPlannedIssue(async (s) => {
      // A checkout of the registered repository, as a person has one.
      const origin = `https://github.com/${s.github.slug}.git`;
      Bun.spawnSync(["git", "remote", "set-url", "origin", origin], { cwd: s.worker.seed });
      const dashboard = await DashboardFixture.start(s.worker, {
        cwd: s.worker.seed,
        env: { TASK_TRACKER: "github" },
      });
      try {
        const [planned] = s.worker.runRecords(s.key);
        const response = await fetch(`${dashboard.baseUrl}/api/runs/${planned!.id}/retry`, {
          method: "POST",
          headers: dashboardWriteHeaders(dashboard.baseUrl),
        });
        expect([response.status, await response.json()], s.detail()).toEqual([
          202,
          expect.objectContaining({ status: "triggered", taskKey: s.key }),
        ]);
        await s.worker.waitFor(
          "the retry's run to end",
          () => {
            const runs = s.worker.runRecords(s.key);
            return runs.length === 2 && runs.every((run) => run.status !== "in_progress")
              ? true
              : undefined;
          },
          30_000,
        );
      } finally {
        await dashboard.stop();
      }
      expect(
        s.worker.runRecords(s.key).map((run) => [run.status, run.outcome_reason]),
        s.detail(),
      ).toEqual([
        ["escalated", WAITING],
        ["escalated", WAITING],
      ]);
      expect(s.plans(), s.detail()).toHaveLength(1);
      expect(s.github.pulls, s.detail()).toEqual([]);
      // The plan is still there to approve.
      s.github.addComment(s.number, "ada", "approve");
      await s.worker.waitForOutput(
        new RegExp(`\\[poll:github\\] ${s.key} completed`),
        90_000,
        "the approved issue to complete",
      );
      expect(s.implementationPrompt(), s.detail()).toContain("E2EPLANFIRST");
      expect(s.github.pulls, s.detail()).toHaveLength(1);
    });
  },
  180_000,
);
