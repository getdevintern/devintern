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
  ["None of step 3 was possible.", ["None of step 3 was possible."]],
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
  const prBody = (briefing: DeliveryBriefing, output: string) =>
    buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Limit requests",
      implementationSummary: briefing.render(output),
      approvedPlan: approvedPlanForPr({ context: { approvedPlan }, briefing }),
    });

  test("a repair and an auto-review pass leave one section with the latest list", () => {
    const base = summary("- Step 3: moved, the file is generated");
    const briefing = new DeliveryBriefing(base);
    briefing.setPlanCheck(["Step 2 (not done)"]);
    expect(section(prBody(briefing, base))).toContain("**2 deviations from the plan.**");

    // The repair does step 2 and says what is left; the next check finds nothing more.
    const repair = summary("- Step 3: moved, the file is generated");
    briefing.record("Verification fix", repair);
    expect(briefing.planDeviations()).toEqual(["Step 3: moved, the file is generated"]);
    briefing.setPlanCheck([]);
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
    briefing.setPlanCheck(["Step 1: other"]);
    briefing.recordAutoReview(history("## What changed\nLock."));
    expect(briefing.planDeviations()).toEqual(["Step 3: moved", "Step 1: other"]);
    briefing.recordAutoReview(
      history("## What changed\nMore.\n## Deviations from the approved plan\nNone"),
    );
    expect(briefing.planDeviations()).toEqual([]);
    // Verification did find something, so it is not credited with finding nothing.
    expect(prBody(briefing, base)).toContain("No deviations reported.");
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
        [{ name: "verify", run: async () => state.briefing.setPlanCheck(["Step 1: other"]) }],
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
      approvedPlan,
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
