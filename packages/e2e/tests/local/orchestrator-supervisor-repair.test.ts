/**
 * How the supervisor repairs a running plan, offline
 * (`docs/code/orchestrator.md`, "Conformance review" and "Re-reviews"): a real
 * `devintern worker` with pull requests on the GitHub fake, and the scripted
 * reviewer and supervisor of `helpers/fake-supervisor-agent.ts`.
 */

import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chainPrPlan } from "../../helpers/github-plans";
import { enqueuePlan, getPlan, planBrief, proposePlan } from "../../helpers/plans";
import { eventsOf, supervisedPrTest, waitForShownPlan } from "../../helpers/supervised-pr-plans";
import { checkedCommand } from "../../helpers/process";
import { supervisorEntries } from "../../helpers/supervisor-script";

/** The supervisor passes every 5 s, so this covers at least two more passes. */
const QUIET_MS = 12_000;

const DIFF = [
  "diff --git a/src/stack-alpha.ts b/src/stack-alpha.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/stack-alpha.ts",
  "@@ -0,0 +1 @@",
  '+export const stack = "ALPHA";',
  "",
].join("\n");

const verdict = (kind: string, status: string, requirement: string) => ({
  calls: [],
  reply: JSON.stringify({
    verdict: kind,
    items: [{ requirement, status, evidence: "src/stack-alpha.ts" }],
  }),
});
const CONFORMS = verdict("conforms", "met", "The stack file is added");

const BROKEN_RULE = "Stack files export `stackName`";
const FIX_REASON = "a exports the wrong name, which other tasks rely on.";
const addFix = (localId: string | undefined, title: string) => ({
  tool: "add_plan_task",
  arguments: {
    ...(localId ? { localId } : {}),
    title,
    brief: `${planBrief("fix-up")}\nE2ESTACKFILEFIX\n`,
    dependsOn: ["a"],
    reason: FIX_REASON,
  },
});

supervisedPrTest(
  "e2e-orchestrator-fixup-task: a violates_contract verdict adds one fix-up that finishes the plan",
  {
    diff: DIFF,
    workspaceToml: "[orchestrator]\nmax_added_tasks = 1",
    script: {
      reviews: [verdict("violates_contract", "deviates", BROKEN_RULE), CONFORMS],
      turns: [
        {
          calls: [addFix(undefined, "Export stackName"), addFix("extra", "One too many")],
          reply: "I added a fix-up.",
        },
      ],
    },
  },
  async ({ worker, client, github, waitForPr, expectNoTokens }) => {
    const input = chainPrPlan(worker.repoName, "Fixed plan");
    const { planId } = await proposePlan(client, {
      ...input,
      contract: BROKEN_RULE,
      tasks: input.tasks.slice(0, 1),
    });
    const aKey = (await enqueuePlan(client, planId)).tasks[0]!.taskKey;
    worker.start();
    await worker.waitForReady();
    const aPr = await waitForPr(aKey);

    // The refused second addition leaves a question, which holds the plan open.
    const held = await waitForShownPlan(worker, planId, "the fix-up to be reviewed", (plan) => {
      return eventsOf(plan, "conformance_verdict").length === 2;
    });
    expect(held.status).toBe("active");
    expect(held).not.toHaveProperty("report");
    const [added, refused] = supervisorEntries(worker, "call");
    expect(added).toMatchObject({ tool: "add_plan_task", isError: false });
    expect(refused).toMatchObject({ tool: "add_plan_task", isError: true });
    expect(refused!.text).toContain("the most it adds alone ([orchestrator] max_added_tasks)");
    expect(refused!.text).toContain("a question was raised for a person instead");
    expect(held.tasks.map((task) => task.localId)).toEqual(["a", "fix-1"]);
    expect(eventsOf(held, "supervisor_add_task")).toHaveLength(1);
    expect(eventsOf(held, "action_refused")).toHaveLength(1);
    expect(worker.injectedRows()).toHaveLength(2);
    const open = held.questions.filter((question) => question.status === "open");
    expect(open).toHaveLength(1);

    const questionId = String(open[0]!.id);
    const dismiss = ["worker", "plans", "dismiss", planId, questionId, "--reason", "e2e"];
    const dismissed = await worker.runCli(dismiss);
    expect(dismissed.exitCode, dismissed.stderr).toBe(0);
    const plan = await waitForShownPlan(worker, planId, "the plan report", (shown) =>
      Boolean(shown.report),
    );

    const turns = supervisorEntries(worker, "turn");
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain(
      `The conformance review of a (https://github.com/${github.slug}/pull/${aPr.number}) found violates contract:`,
    );
    expect(turns[0]!.prompt).toContain(`deviates: ${BROKEN_RULE}`);

    const fixKey = plan.tasks[1]!.taskKey!;
    const fixPr = await waitForPr(fixKey);
    // Stacked on the PR it fixes, with its own commit.
    expect(fixPr.base).toBe(aPr.head);
    const files = await checkedCommand(
      ["git", `--git-dir=${worker.remote}`, "ls-tree", "--name-only", `${fixPr.head}:src`],
      worker.root,
      worker.env,
    );
    expect(files).toContain("stack-fix.ts");
    expect(github.prs.size).toBe(2);

    const named = { localId: "fix-1", title: "Export stackName", reason: FIX_REASON };
    expect(eventsOf(plan, "supervisor_add_task")).toMatchObject([
      { actor: `supervisor:${planId}`, detail: { ...named, fixes: ["a"], dependsOn: ["a"] } },
    ]);
    const seen = await getPlan(client, planId);
    expect(seen.tasks).toMatchObject([
      { localId: "a", decisions: [{ kind: "follow_up", ...named }] },
      { localId: "fix-1", status: "done" },
    ]);
    expect(plan).toMatchObject({ status: "completed", report: { outcome: "completed" } });
    expect(plan.report!.markdown).toContain("### fix-1: Export stackName");
    expect(plan.report!.markdown).toContain(`add task fix-1: ${FIX_REASON}`);
    expect(plan.report!.markdown).toContain(
      "- Conformance: violates contract (findings addressed by fix-1)",
    );
    expect(plan.report!.markdown).not.toContain("unresolved conformance findings");

    await Bun.sleep(QUIET_MS);
    expect(supervisorEntries(worker, "turn")).toHaveLength(1);
    // `a` was not reviewed again for its own fix.
    expect(supervisorEntries(worker, "turn", "reviews")).toHaveLength(2);
    expectNoTokens(JSON.stringify([turns, plan]));
  },
);

const OLD_CONTRACT = "Stack files export `stack` (E2EOLDCONTRACT).";
const NEW_CONTRACT = "Stack files export `stackName` (E2ENEWCONTRACT).";
const AMEND_REASON = "The first name clashes with an existing export.";

supervisedPrTest(
  "e2e-orchestrator-amend-contract: the new contract reaches pending briefs and open PRs are re-reviewed",
  {
    diff: DIFF,
    script: {
      reviews: [verdict("gaps", "missing", "The stack name is exported"), CONFORMS, CONFORMS],
      turns: [
        {
          calls: [
            {
              tool: "amend_contract",
              arguments: { contract: NEW_CONTRACT, reason: AMEND_REASON },
            },
          ],
          reply: "I amended the contract.",
        },
      ],
    },
  },
  async ({ worker, client, github, waitForPr, expectNoTokens }) => {
    const prompts = join(worker.root, "agent-prompts.txt");
    worker.env.E2E_AGENT_PROMPT_FILE = prompts;
    // `b` waits for the merge of `a`'s PR, so it is pending during the turn and the re-review.
    const input = chainPrPlan(worker.repoName, "Amended plan", "merged");
    const { planId } = await proposePlan(client, { ...input, contract: OLD_CONTRACT });
    const [aKey, bKey] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey) as [
      string,
      string,
    ];
    worker.start();
    await worker.waitForReady();
    const aPr = await waitForPr(aKey);

    const reviewed = await waitForShownPlan(worker, planId, "the re-review of a", (plan) => {
      return eventsOf(plan, "conformance_verdict").length === 2;
    });
    expect(reviewed.tasks.map((task) => task.status)).toEqual(["done", "pending"]);
    expect(supervisorEntries(worker, "call")).toMatchObject([
      { tool: "amend_contract", isError: false },
    ]);
    expect(eventsOf(reviewed, "supervisor_amend_contract")).toMatchObject([
      { detail: { reason: AMEND_REASON, updated: ["b"], skipped: [] } },
    ]);
    expect(eventsOf(reviewed, "conformance_verdict").map((e) => e.detail)).toMatchObject([
      { localId: "a", verdict: "gaps" },
      { localId: "a", verdict: "conforms", reason: "contract amended" },
    ]);
    expect(reviewed.tasks[0]!.conformance).toMatchObject({ verdict: "conforms" });
    const [first, again] = supervisorEntries(worker, "turn", "reviews");
    expect(first!.prompt).toContain("E2EOLDCONTRACT");
    expect(again!.prompt).toContain("The shared contract was amended");
    expect(again!.prompt).toContain("E2ENEWCONTRACT");
    expect(again!.prompt).not.toContain("E2EOLDCONTRACT");

    // Only `b` runs from here on; `a`'s run is the positive control for the capture.
    expect(existsSync(prompts) && readFileSync(prompts, "utf8")).toContain("E2EOLDCONTRACT");
    writeFileSync(prompts, "");
    github.mergePr(aPr.number);
    await waitForPr(bKey);
    const bPrompt = readFileSync(prompts, "utf8");
    expect(bPrompt.split("E2ENEWCONTRACT")).toHaveLength(2);
    expect(bPrompt).not.toContain("E2EOLDCONTRACT");

    const plan = await waitForShownPlan(worker, planId, "the plan report", (shown) =>
      Boolean(shown.report),
    );
    expect(plan).toMatchObject({ status: "completed", questions: [] });
    await Bun.sleep(QUIET_MS);
    // Two reviews of `a` and one of `b`: the re-review queued nothing further.
    expect(supervisorEntries(worker, "turn", "reviews")).toHaveLength(3);
    expect(supervisorEntries(worker, "turn")).toHaveLength(1);
    expectNoTokens(JSON.stringify([bPrompt, plan]));
  },
);

const CAVEAT = "E2E left the docs unwritten";

supervisedPrTest(
  "e2e-orchestrator-partial-with-pr: a partial task with a PR counts as delivered",
  {
    diff: DIFF,
    workspaceToml: "[orchestrator]\nconformance_review = false",
    script: {
      turns: [
        {
          calls: [
            { tool: "accept_verdict", arguments: { task: "a", reason: "Docs are not needed." } },
          ],
          reply: "I accepted the caveat.",
        },
      ],
    },
  },
  async ({ worker, client, waitForPr, expectNoTokens }) => {
    worker.env.E2E_AGENT_PARTIAL_STACK = "ALPHA";
    const { planId } = await proposePlan(client, chainPrPlan(worker.repoName, "Partial plan"));
    const [aKey, bKey] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey) as [
      string,
      string,
    ];
    worker.start();
    await worker.waitForReady();
    const aPr = await waitForPr(aKey);
    const bPr = await waitForPr(bKey);
    expect(bPr.base).toBe(aPr.head);

    const plan = await waitForShownPlan(worker, planId, "the plan report", (shown) =>
      Boolean(shown.report),
    );
    expect(plan).toMatchObject({ status: "completed", questions: [] });
    expect(eventsOf(plan, "dependents_blocked")).toEqual([]);
    expect(eventsOf(plan, "supervisor_turn")).toMatchObject([
      { detail: { localId: "a", triggers: ["partial"] } },
    ]);
    const [turn] = supervisorEntries(worker, "turn");
    expect(turn!.prompt).toContain(CAVEAT);
    expect(supervisorEntries(worker, "call")).toMatchObject([{ isError: false }]);
    const [aSection, bSection] = plan.report!.markdown.split("### b:");
    expect(aSection).toContain(`- Caveat: partial: ${CAVEAT}`);
    expect(bSection).not.toContain("Caveat");
    expectNoTokens(JSON.stringify([turn, plan]));
  },
);
