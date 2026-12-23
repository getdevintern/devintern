/**
 * A CI repair that changes nothing explains itself on the GitHub PR, fully
 * offline.
 *
 * Same wiring as `worker-github-ci-repair.test.ts`, with
 * `CI_FIX_MAX_ATTEMPTS=1`: the worker opens PR #7, the test fails a commit
 * status on its head, and the CI-fix agent turn prints the file named by
 * `E2E_CI_NO_CHANGE_FILE` without editing anything. The agent's text crosses
 * from the repair subprocess to the worker through the run record and ends up
 * in the public "could not fix" comment, so it is checked there and in
 * `worker runs show --json`.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";

const cliTest = test.skipIf(!existsSync(cliPath));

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

const SUMMARY_START = "<!-- devintern:summary:start -->";
const SUMMARY_END = "<!-- devintern:summary:end -->";
const ASSESSMENT_HEADING = "The agent's assessment, from its latest attempt that made no change:";
const RERUN_HINT = "Re-running the failed job is also an option.";

/**
 * Open the agent PR, fail a check on its head, and wait for the single allowed
 * repair attempt to end in the "could not fix" comment.
 */
async function escalate(answer: string, { crash = false } = {}) {
  const fixture = new GitHubOfflineWorker({
    workspaceToml: ["ci_failure_fix = true"],
    env: { CI_FIX_MAX_ATTEMPTS: "1" },
  });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker, github } = fixture;
  const answerFile = join(worker.root, "ci-answer.md");
  await Bun.write(answerFile, answer);
  worker.env.E2E_CI_NO_CHANGE_FILE = answerFile;
  // Inert until the file exists: the next agent run then fails once.
  const failOnce = join(worker.root, "fail-next-agent");
  worker.env.E2E_FAIL_ONCE_FILE = failOnce;
  const { branch, detail } = await fixture.openAgentPr();
  if (crash) await Bun.write(failOnce, "fail\n");

  const head = fixture.remoteSha(branch)!;
  const check = `E2E_CI_FIX_MARKER_${crypto.randomUUID()}`;
  const gitLinesBefore = fixture.gitLines().length;
  github.failCommitStatus(head, check);
  const comment = await worker.waitFor(
    "the 'could not fix' comment",
    () => github.comments.find((c) => c.body.includes("could not fix")),
    90_000,
  );
  const ciFixRuns = () => worker.runRecords().filter((run) => run.origin === "ci_fix");

  /** One attempt, one comment, nothing pushed, and it stays that way. */
  const expectSettled = async () => {
    // Another failure on the escalated head must add no run and no comment.
    github.failCommitStatus(head, `E2E_CI_FIX_MARKER_${crypto.randomUUID()}`);
    const requestsBefore = github.requests.length;
    await Bun.sleep(5_000);
    expect(github.requests.length, detail()).toBeGreaterThan(requestsBefore);

    expect(github.comments, detail()).toHaveLength(1);
    expect(worker.agentInvocations(), detail()).toEqual([{ mode: "implement" }, { mode: "ci" }]);
    expect(
      ciFixRuns().map((run) => run.status),
      detail(),
    ).toEqual(["failed"]);
    expect(fixture.remoteSha(branch), detail()).toBe(head);
    expect(
      fixture
        .gitLines(gitLinesBefore)
        .filter((line) => line.startsWith("push ") && !line.includes("--dry-run")),
      detail(),
    ).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  };

  return { worker, body: comment.body, check, ciFixRuns, expectSettled, detail };
}

/** The quoted lines between the assessment heading and the closing paragraph. */
function assessment(body: string): string {
  const start = body.indexOf(`${ASSESSMENT_HEADING}\n\n`);
  const end = body.indexOf("\n\nI have stopped retrying");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return body.slice(start + ASSESSMENT_HEADING.length + 2, end);
}

const explanation = [
  "The failing check needs a repository secret that this run does not have.",
  "",
  "Next step: add the secret, then re-run the job.",
];
const blockAnswer = [
  "E2EOUTSIDEBEFORE: reading the job log.",
  SUMMARY_START,
  ...explanation,
  SUMMARY_END,
  "E2EOUTSIDEAFTER: done.",
].join("\n");

cliTest(
  "a CI fix that changes nothing quotes the agent's explanation in the one escalation comment",
  async () => {
    const { body, check, expectSettled } = await escalate(blockAnswer);
    expect(body).toContain("could not fix the following CI failure(s)");
    expect(body).toContain("after 1 attempt(s)");
    expect(body).toContain(`- ${check}`);
    expect(assessment(body)).toBe([`> ${explanation[0]}`, ">", `> ${explanation[2]}`].join("\n"));
    expect(body).toContain(RERUN_HINT);
    expect(body).not.toContain("E2EOUTSIDE");
    await expectSettled();
  },
  180_000,
);

cliTest(
  "a CI fix attempt that crashes posts the comment without an assessment",
  async () => {
    const { body, check, expectSettled } = await escalate(blockAnswer, { crash: true });
    expect(body).toContain(`- ${check}`);
    expect(body).not.toContain("assessment");
    expect(body).not.toContain(explanation[0]);
    expect(body).not.toContain(RERUN_HINT);
    expect(body).not.toMatch(/^>/m);
    await expectSettled();
  },
  180_000,
);

cliTest(
  "the quoted explanation is redacted, defused and cut from the start",
  async () => {
    const token = `ghp_${crypto.randomUUID().replaceAll("-", "")}`;
    const conclusion = `E2ECONCLUSION${crypto.randomUUID().replaceAll("-", "")}`;
    const filler = Array.from(
      { length: 40 },
      (_, i) => `Log line ${i}: the integration step timed out waiting for the service.`,
    );
    // The risky text sits near the end, so the cut cannot be what removes it.
    const answer = [
      SUMMARY_START,
      "E2ESTARTOFEXPLANATION",
      ...filler,
      `The job log printed the token ${token} in clear text.`,
      "Ask @someone to rotate it.",
      "<!-- devintern:fake -->",
      conclusion,
      SUMMARY_END,
    ].join("\n");
    expect(answer.length).toBeGreaterThan(1_500);

    const { worker, body, ciFixRuns, expectSettled } = await escalate(answer);
    const quoted = assessment(body);
    expect(quoted.split("\n").filter((line) => !line.startsWith(">"))).toEqual([]);
    expect(body).not.toContain(token);
    expect(quoted).toContain("printed the token [redacted] in clear text.");
    expect(quoted).toContain("> Ask @\u200bsomeone to rotate it.");
    expect(body).not.toContain("@someone");
    expect(quoted).toContain("> <\u200b!-- devintern:fake -->");
    expect(body).not.toContain("<!-- devintern:fake");
    expect(quoted.endsWith(`> ${conclusion}`)).toBe(true);
    expect(quoted.startsWith("> …")).toBe(true);
    expect(body).not.toContain("E2ESTARTOFEXPLANATION");

    const [run] = ciFixRuns();
    const shown = await worker.runCli(["worker", "runs", "show", String(run?.id), "--json"]);
    expect(shown.exitCode).toBe(0);
    // Positive control: the explanation is in the stored run that was read.
    expect(shown.stdout).toContain(conclusion);
    expect(shown.stdout).toContain("[redacted]");
    expect(shown.stdout.includes(token), "raw token in `worker runs show --json`").toBe(false);
    expect(shown.stderr.includes(token), "raw token in `worker runs show` stderr").toBe(false);
    expect(worker.logs.includes(token), "raw token in the worker log").toBe(false);
    await expectSettled();
  },
  180_000,
);
