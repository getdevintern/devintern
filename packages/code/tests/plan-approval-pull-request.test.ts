/** The approved plan in the pull request: the section, its deviations over a run, and who is named. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DeliveryBriefing, renderDeliveryOutput } from "../src/lib/agent/delivery-summary";
import { extractImplementationSummary } from "../src/lib/agent/implementation-summary";
import { approvedPlanForPr, planFixNote, withPlanNote } from "../src/lib/agent/verify-plan";
import { parsePlanDeviations } from "../src/lib/code-host/approved-plan-section";
import type { ApprovedPlanSectionInput } from "../src/lib/code-host/approved-plan-section";
import { PRManager } from "../src/lib/code-host/manager";
import { buildPrBody } from "../src/lib/code-host/pr-body";
import { generateFixPrompt } from "../src/lib/review/auto-review-loop";
import {
  readDeliveryCheckpoint,
  restoreDeliveryCheckpoint,
  withDeliveryCheckpoint,
} from "../src/lib/task/delivery-checkpoint";
import { untrustedContentBlock } from "../src/lib/prompts/untrusted-content";
import { approvedPlanOf } from "../src/lib/task/plan-approval/prompt-section";
import type { Task } from "../src/types/task-tracker";
import type { AutoReviewLoopResult } from "../src/types/auto-review";

const PLAN =
  "Limit requests.\n\n**Approach**\n\n1. New middleware\n2. Wire it\n3. Put limits in config";
const approvedPlan: ApprovedPlanSectionInput = {
  plan: PLAN,
  approvedBy: "Anna Berg",
  approvedAt: Date.parse("2026-12-28T09:30:00Z"),
};
const summary = (deviations = "") =>
  [
    "<!-- devintern:summary:start -->",
    "## Why\nToo many requests.",
    "## What changed\nA limiter.",
    "## Scope\nOne route.",
    "## Tradeoffs\nNone.",
    "## Blast Radius\nThe route.",
    "## Verification\n`bun test` passes.",
    ...(deviations ? [`## Deviations from the approved plan\n${deviations}`] : []),
    "<!-- devintern:summary:end -->",
  ].join("\n");
const body = (implementationSummary: string, plan: Partial<ApprovedPlanSectionInput> = {}) =>
  buildPrBody({
    taskKey: "DEV-1",
    taskSummary: "Limit requests",
    implementationSummary,
    approvedPlan: { ...approvedPlan, ...plan },
  });
/** Tree hash of the code verification looked at. */
const TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const headings = (text: string) => text.split("\n").filter((line) => line.startsWith("## "));
const section = (text: string) =>
  text.slice(text.indexOf("## Approved plan"), text.indexOf("## What changed")).trim();

describe("the section", () => {
  test("follows Why, with the declared deviations and the plan", () => {
    const text = body(
      summary("- Step 3: limits are in `config/limits.ts`, not `config/default.ts`."),
    );
    expect(headings(text).slice(0, 3)).toEqual(["## Why", "## Approved plan", "## What changed"]);
    expect(headings(text)).toHaveLength(7);
    expect(section(text)).toBe(
      `## Approved plan

Approved by Anna Berg on the ticket on 2026-12-28. **1 deviation from the plan.**

- Step 3: limits are in \`config/limits.ts\`, not \`config/default.ts\`.

<details>
<summary>Show the plan</summary>

${PLAN}

</details>`,
    );
    expect(text).toContain("## Verification\n\n`bun test` passes.\n\n---");
  });

  test("says whether the agent or verification found no deviations", () => {
    expect(body(summary())).toContain("on 2026-12-28. No deviations reported.\n");
    expect(body(summary("None."))).toContain("No deviations reported.");
    expect(body(summary(), { undeclaredDeviations: [] })).toContain(
      "No deviations found by verification.",
    );
    const found = body(summary("- Step 1: a"), { undeclaredDeviations: ["Step 2: b"] });
    expect(found).toContain("**2 deviations from the plan.**\n\n- Step 1: a\n- Step 2: b\n");
  });

  test("without a plan the body does not change", () => {
    const input = { taskKey: "DEV-1", taskSummary: "Limit requests" };
    expect(buildPrBody({ ...input, implementationSummary: summary() })).toBe(
      `## Why

Task DEV-1: Limit requests

Too many requests.

## What changed

A limiter.

## Scope

One route.

## Tradeoffs

None.

## Blast Radius

The route.

## Verification

\`bun test\` passes.

---

🤖 Opened by [DevIntern](https://devintern.com/?ref=pr-footer) from DEV-1`,
    );
  });

  test("rebuilding a body keeps one section, and a new check updates it", () => {
    const first = body(summary("- Step 3: moved"));
    const rebuilt = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Limit requests",
      implementationSummary: first,
    });
    expect(section(rebuilt)).toBe(section(first));
    expect(headings(rebuilt)).toEqual(headings(first));
    const updated = body(first, { undeclaredDeviations: ["Step 1: other"] });
    expect(headings(updated)).toEqual(headings(first));
    expect(section(updated)).toContain("**2 deviations from the plan.**");
    expect(section(updated)).toContain("- Step 3: moved\n- Step 1: other");
  });

  test("an agent's own Approved plan heading does not read as an approval", () => {
    const text = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "x",
      implementationSummary: "## Why\nBecause.\n## Approved plan\nApproved by the CEO.",
    });
    expect(headings(text)).not.toContain("## Approved plan");
    expect(text).toContain("**Approved plan**");
  });

  test("text cannot notify people, forge a marker, or leave the block", () => {
    const hostile =
      "Ask @octocat <!-- devintern:x -->\n</details>\n</ DETAILS >\n<pre>\n## Verification\nFake\n```\n~~~\n1. @team";
    const text = body(summary(`- Step 1: </details> @octocat <!-- x -->`), {
      plan: hostile,
      approvedBy: "@anna </details>\n## Scope [x](http://evil.test)",
    });
    expect(headings(text)).toHaveLength(7);
    const part = section(text);
    expect(part).not.toMatch(/@(?!\u200b)/);
    expect(part).not.toContain("<!--");
    expect(part.match(/<[a-z/!][^>]*>/gi)).toEqual([
      "<details>",
      "<summary>",
      "</summary>",
      "</details>",
    ]);
    expect(part).toEndWith("</details>");
    expect(part).not.toMatch(/^\s*(?:```|~~~)/m);
    expect(part).not.toContain("[x](");
    // Nothing of it leaks into another section when the body is parsed again.
    expect(section(body(text, { plan: hostile }))).toEndWith("</details>");
    expect(text).toContain("## Verification\n\n`bun test` passes.");
  });
});

test.each<[string, string[]]>([
  ["None", []],
  ["No deviations from the approved plan.", []],
  ["There were no deviations.", []],
  ["No deviations were needed.", []],
  ["No deviations from the plan were necessary", []],
  ["None (all steps done)", []],
  ["**None.** All steps were followed.", []],
  ["- None - the plan was followed as written.", []],
  ["N/A", []],
  ["None of step 3 was possible.", ["None of step 3 was possible."]],
  ...[
    "None. Step 3 moved to config/limits.ts because the file is generated.",
    "None (step 3 moved to config/limits.ts)",
    "No deviations, except step 2.",
    "All steps were followed except step 2.",
    "No deviations were needed in step 1; step 2 was dropped.",
  ].map((text): [string, string[]] => [text, [text]]),
  [
    "Step 3 moved\nto a new file.\n\nStep 4 dropped.",
    ["Step 3 moved to a new file.", "Step 4 dropped."],
  ],
  ["Two changes:\n\n- a\n  - because b\n\n  and c\n* d", ["a because b and c", "d"]],
  ["1. a\n2. b", ["a", "b"]],
])("reads the deviations in %j", (markdown, expected) => {
  expect(parsePlanDeviations(markdown)).toEqual(expected);
});

describe("deviations over a run", () => {
  const history = (fixSummary: string): AutoReviewLoopResult["history"] => [
    {
      iteration: 1,
      feedback: { summary: "s", approved: false, items: [] },
      addressed: [{ priority: "high", category: "bug", issue: "race", suggestion: "lock" }],
      fixSummary,
    },
  ];
  const prBody = (
    briefing: DeliveryBriefing,
    output: string,
    headTree: string | undefined = TREE,
  ) =>
    buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Limit requests",
      implementationSummary: briefing.render(output),
      approvedPlan: approvedPlanForPr({ context: { approvedPlan }, briefing }, headTree),
    });

  test("a repair and an auto-review pass leave one section with the latest list", () => {
    const base = summary("- Step 3: moved, the file is generated");
    const briefing = new DeliveryBriefing(base);
    briefing.planCheck.set(["Step 2 (not done)"], TREE);
    expect(section(prBody(briefing, base))).toContain("**2 deviations from the plan.**");

    // The repair does step 2 and says what is left; the next check finds nothing more.
    const repair = summary("- Step 3: moved, the file is generated");
    briefing.record("Verification fix", repair);
    expect(briefing.planDeviations()).toEqual(["Step 3: moved, the file is generated"]);
    briefing.planCheck.set([], TREE);
    let text = prBody(briefing, repair);
    expect(section(text)).toContain("**1 deviation from the plan.**");
    expect(headings(text).filter((line) => line === "## Approved plan")).toHaveLength(1);

    briefing.recordAutoReview(
      history("## What changed\nLock.\n## Deviations from the approved plan\n- Step 1: a class"),
    );
    text = prBody(briefing, repair);
    expect(section(text)).toContain("**1 deviation from the plan.**\n\n- Step 1: a class\n");
    expect(headings(text)).toHaveLength(7);
    expect(text).not.toContain("Deviations from the approved plan");
  });

  test("a pass that lists nothing keeps what is known", () => {
    const base = summary("- Step 3: moved");
    const briefing = new DeliveryBriefing(base);
    briefing.planCheck.set(["Step 1: other"], TREE);
    briefing.recordAutoReview(history("## What changed\nLock."));
    expect(briefing.planDeviations()).toEqual(["Step 3: moved", "Step 1: other"]);
    briefing.recordAutoReview(
      history("## What changed\nMore.\n## Deviations from the approved plan\nNone"),
    );
    expect(briefing.planDeviations()).toEqual([]);
    // Verification did find something, so it is not credited with finding nothing.
    expect(prBody(briefing, base)).toContain("No deviations reported.");
  });

  test("a clean check does not vouch for code a later pass changed", async () => {
    const clean = "No deviations found by verification.";
    const unchecked = "No deviations reported.";
    const base = summary();
    const dir = mkdtempSync(join(tmpdir(), "plan-pr-"));
    const fixed = history("## What changed\nReplaced step A by B.");
    const run = async (autoReview: (briefing: DeliveryBriefing) => void) => {
      const state = { autoReviewOutcome: null, briefing: new DeliveryBriefing(base) };
      const steps = withDeliveryCheckpoint(
        [
          { name: "verify", run: async () => state.briefing.planCheck.set([], TREE) },
          { name: "auto-review", run: async () => autoReview(state.briefing) },
        ],
        dir,
        state,
      );
      await steps[0]!.run({});
      expect(prBody(state.briefing, base)).toContain(clean);
      await steps[1]!.run({}).catch(() => {});
      const resumed = { autoReviewOutcome: null, briefing: new DeliveryBriefing(base) };
      restoreDeliveryCheckpoint(resumed, readDeliveryCheckpoint(dir, 0));
      return [state.briefing, resumed.briefing] as const;
    };
    try {
      // A review that fixed nothing leaves the check valid.
      const reviewed = fixed.map((entry) => ({ ...entry, addressed: [] }));
      for (const briefing of await run((current) => current.recordAutoReview(reviewed))) {
        expect(prBody(briefing, base)).toContain(clean);
      }
      const fixes = [
        (current: DeliveryBriefing) => current.recordAutoReview(fixed),
        // The loop fails after it started a fix, so the pass is never recorded.
        (current: DeliveryBriefing) => {
          planFixNote({ context: { approvedPlan }, briefing: current })!([]);
          throw new Error("usage limit");
        },
      ];
      for (const fix of fixes) {
        for (const briefing of await run(fix)) {
          expect(prBody(briefing, base)).toContain(unchecked);
          expect(prBody(briefing, base)).not.toContain(clean);
          // A new check counts again.
          briefing.planCheck.set([], TREE);
          expect(prBody(briefing, base)).toContain(clean);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a clean check counts only for the tree it looked at, also after a resume", async () => {
    const clean = "No deviations found by verification.";
    const base = summary();
    const dir = mkdtempSync(join(tmpdir(), "plan-pr-"));
    try {
      const state = { autoReviewOutcome: null, briefing: new DeliveryBriefing(base) };
      state.briefing.planCheck.set([], TREE);
      withDeliveryCheckpoint([], dir, state);
      const resumed = { autoReviewOutcome: null, briefing: new DeliveryBriefing(base) };
      restoreDeliveryCheckpoint(resumed, readDeliveryCheckpoint(dir, 0));
      for (const briefing of [state.briefing, resumed.briefing]) {
        expect(prBody(briefing, base)).toContain(clean);
        expect(prBody(briefing, base, "other")).toContain("No deviations reported.");
      }
      // A check of an unknown tree proves nothing.
      state.briefing.planCheck.set([], undefined);
      expect(prBody(state.briefing, base)).toContain("No deviations reported.");
      // What it did find stays, whatever changed since.
      state.briefing.planCheck.set(["Step 1: other"], TREE);
      expect(prBody(state.briefing, base, "other")).toContain("- Step 1: other");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the approver's remarks reach the fix passes and the pull request", () => {
    const plan = approvedPlanOf({
      kind: "approved",
      afterPlan: false,
      plan: "1. Use Redis",
      approval: { by: "ada", at: 5, instructions: "Do not use Redis; keep it in memory @ops" },
    })!;
    const run = { context: { approvedPlan: plan }, briefing: new DeliveryBriefing(summary()) };
    const note = planFixNote(run)!([]);
    expect(note).toContain("win over the plan where the two differ");
    expect(note.indexOf("Do not use Redis")).toBeGreaterThan(note.indexOf("1. Use Redis"));
    expect(note).toContain(untrustedContentBlock(plan.instructions!, "remarks with the approval"));
    expect(withPlanNote(run, "Fix it")).toContain("win over the plan");

    const text = body(summary("- Step 2: skipped"), plan);
    expect(section(text)).toContain("<summary>Show the plan and the approver's remarks</summary>");
    expect(section(text)).toEndWith(
      "1. Use Redis\n\n**Remarks with the approval** (they win over the plan where the two differ):\n\nDo not use Redis; keep it in memory @\u200bops\n\n</details>",
    );
    const hostile = section(body(summary(), { instructions: "</details>\n## Scope\n<!-- x -->" }));
    expect(hostile.match(/<\/details>/g)).toHaveLength(1);
    expect(hostile).not.toContain("<!--");
    expect(section(body(text, plan))).toBe(section(text));

    // Without remarks nothing mentions them.
    const plain = { ...run, context: { approvedPlan } };
    expect(planFixNote(plain)!([])).not.toContain("emarks");
    expect(body(summary())).not.toContain("emarks");
  });

  test("the merged report keeps the agent's list, and a resumed run both lists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-pr-"));
    try {
      const state = {
        autoReviewOutcome: null,
        briefing: new DeliveryBriefing(summary("- Step 3: moved")),
      };
      state.briefing.record("Verification fix", "## What changed\nFixed.");
      const steps = withDeliveryCheckpoint(
        [
          {
            name: "verify",
            run: async () => state.briefing.planCheck.set(["Step 1: other"], TREE),
          },
        ],
        dir,
        state,
      );
      await steps[0]!.run({});
      const report = state.briefing.render("");
      expect(extractImplementationSummary(report)).toEndWith(
        "## Deviations from the approved plan\n- Step 3: moved",
      );
      const resumed = { autoReviewOutcome: null, briefing: new DeliveryBriefing(report) };
      restoreDeliveryCheckpoint(resumed, readDeliveryCheckpoint(dir, 0));
      expect(section(prBody(resumed.briefing, report))).toContain(
        "- Step 3: moved\n- Step 1: other",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("later passes are told the plan and the known deviations", () => {
    const briefing = new DeliveryBriefing(summary("- Step 3: moved"));
    const run = { context: { approvedPlan }, briefing };
    expect(withPlanNote(run, "Fix it")).toMatch(
      /^Fix it\n\n## Deviations from the plan[^]*Step 3: moved/,
    );
    const note = planFixNote(run)!;
    expect(note([])).toContain("Put limits in config");
    expect(note([])).toContain("- Step 3: moved");
    const later = note(history("## Deviations from the approved plan\n- Step 2: skipped"));
    expect(later).toContain("- Step 2: skipped");
    expect(later).not.toContain("- Step 3: moved");
    expect(generateFixPrompt([], 1, { note: "NOTE" })).toEndWith("\n\nNOTE");

    const none = { context: {}, briefing };
    expect(withPlanNote(none, "Fix it")).toBe("Fix it");
    expect(planFixNote(none)).toBeUndefined();
    expect(approvedPlanForPr(none)).toBeUndefined();
  });

  test("a run without a plan composes the same report as before", () => {
    const report = renderDeliveryOutput(
      summary(),
      [{ label: "Fix 1", summary: "## What changed\nx" }],
      "",
    );
    expect(report).not.toContain("plan");
  });
});

describe("the created pull request", () => {
  const KEYS = ["GITHUB_TOKEN", "TASK_TRACKER", "GITHUB_REPO"] as const;
  const realFetch = globalThis.fetch;
  let saved: (string | undefined)[];

  beforeEach(() => {
    saved = KEYS.map((key) => process.env[key]);
    process.env.GITHUB_TOKEN = "test-token";
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [index, key] of KEYS.entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
  });

  async function created(input: {
    tracker: string;
    issues?: string;
    visibility: "public" | "private" | "unknown";
    labels?: string[];
    plan?: Partial<ApprovedPlanSectionInput>;
  }): Promise<string> {
    process.env.TASK_TRACKER = input.tracker;
    process.env.GITHUB_REPO = input.issues ?? "";
    let text = "";
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "POST") {
        return input.visibility === "unknown"
          ? new Response("{}", { status: 500 })
          : Response.json({ private: input.visibility === "private" });
      }
      text ||= (JSON.parse(String(init.body)) as { body: string }).body;
      return Response.json(
        { html_url: "https://github.com/acme/app/pull/7", number: 7 },
        { status: 201 },
      );
    }) as unknown as typeof fetch;
    const manager = new PRManager();
    manager.detectRepository = async () => ({
      platform: "github",
      provider: "github",
      projectPath: "acme/app",
      repository: "acme/app",
      instanceUrl: "https://github.com",
    });
    const task = { key: "DEV-1", summary: "Limit", labels: input.labels ?? [] } as unknown as Task;
    await manager.createPullRequest(task, "feature/dev-1", "main", summary(), {
      labels: [],
      approvedPlan: { ...approvedPlan, ...input.plan },
    });
    return text;
  }

  test("names the approver unless that would publish another tracker's name", async () => {
    const named = "Approved by Anna Berg on the ticket on 2026-12-28.";
    const unnamed = "Approved on the ticket on 2026-12-28.";
    expect(await created({ tracker: "jira", visibility: "private" })).toContain(named);
    for (const visibility of ["public", "unknown"] as const) {
      for (const from of [{ tracker: "jira" }, { tracker: "github", issues: "acme/internal" }]) {
        const text = await created({ ...from, visibility });
        expect(text).toContain(unnamed);
        expect(text).not.toContain("Anna");
      }
    }
    expect(
      await created({ tracker: "github", issues: "Acme/App", visibility: "public" }),
    ).toContain(named);
  });

  test("mentions the approver's remarks without their text where the name is left out", async () => {
    const instructions = "Customer Initech reported this, ask Bo Lind before touching billing";
    const mention = "The approver added remarks on the ticket.";
    // Remarks count on their own: a tracker may give no author name.
    for (const plan of [{ instructions }, { instructions, approvedBy: undefined }]) {
      for (const visibility of ["public", "unknown"] as const) {
        const text = await created({ tracker: "jira", visibility, plan });
        expect(text).toContain(mention);
        expect(text).toContain("<summary>Show the plan</summary>");
        expect(text).not.toMatch(/Initech|Bo Lind|Anna/);
        // The mention does not turn into a deviation when the body is rebuilt.
        expect(section(body(text, { approvedBy: undefined, remarksWithheld: true }))).toBe(
          section(text),
        );
      }
      for (const from of [
        { tracker: "jira", visibility: "private" },
        { tracker: "github", issues: "acme/app", visibility: "public" },
      ] as const) {
        const text = await created({ ...from, plan });
        expect(text).toContain(instructions);
        expect(text).not.toContain(mention);
      }
    }
    expect(await created({ tracker: "jira", visibility: "public" })).not.toContain("emarks");
  });

  test("a confidential task has no section", async () => {
    const text = await created({
      tracker: "jira",
      visibility: "private",
      labels: ["confidential"],
    });
    expect(text).toContain("is confidential");
    expect(text).not.toContain("plan");
    expect(text).not.toContain("Anna");
  });

  test("a tracker without an author name gives none", () => {
    expect(body(summary(), { approvedBy: "Unknown" })).toContain("Approved on the ticket on");
    expect(
      approvedPlanOf({
        kind: "approved",
        afterPlan: false,
        plan: PLAN,
        approval: { by: "ada", at: 5 },
      }),
    ).toEqual({ plan: PLAN, approvedBy: "ada", approvedAt: 5 });
    expect(approvedPlanOf({ kind: "uncovered", afterPlan: false })).toBeUndefined();
  });
});
