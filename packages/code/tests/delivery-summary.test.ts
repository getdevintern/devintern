import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  composeDeliverySummary,
  DeliveryBriefing,
  deliveredVerificationCaveats,
  renderDeliveryOutput,
  splitPassOutput,
} from "../src/lib/agent/delivery-summary";
import {
  deliveryDispositionFailure,
  outcomeRunDisposition,
  parseImplementationOutcome,
} from "../src/lib/agent/implementation-outcome";
import { readImplementationReport } from "../src/lib/agent/implementation-report";
import { extractImplementationSummary } from "../src/lib/agent/implementation-summary";
import { parseRunSuggestions } from "../src/lib/agent/run-suggestions";
import { buildPrBody, parsePrBodySections } from "../src/lib/code-host/pr-body";
import type { AutoReviewLoopResult } from "../src/types/auto-review";

const START = "<!-- devintern:summary:start -->";
const END = "<!-- devintern:summary:end -->";

function report(body: string, trailer = ""): string {
  return `Working on it...\n${START}\n${body}\n${END}${trailer ? `\n${trailer}` : ""}`;
}

const implementation = report(`## Why
Auto-review never stopped when the finding count stayed flat.
## What changed
Added a flat-count stop rule in \`auto-review-loop.ts\`.
## Scope
Included: the local auto-review loop. Excluded: remote PR review.
## Tradeoffs
A flat count can stop one iteration early.
## Blast Radius
\`run-harness-finalize.ts\` reads the loop result.
## Verification
- \`bun run lint\` (including knip): passes
- Not run: offline e2e`);

const verifyFix = report(
  `## Why
The verification review found that the stop rule ignored new findings.
## What changed
The stop rule now compares finding identifiers.
## Scope
Included: fixes for all five verification findings.
## Tradeoffs
None.
## Blast Radius
Same as before.
## Verification
- \`bun run test\`: passes`,
  "<!-- devintern:outcome status=done -->",
);

const autoReviewFix1 = `## What changed
The flat-count rule also requires an unchanged severity mix.
## Verification
- Offline e2e: 3/3 pass`;

const autoReviewFix2 = `## What changed
Identifier matching ignores stopwords. Draft PRs are now skipped by the hook.
## Verification
- knip could not run in the sandbox
- Committed with \`--no-verify\``;

const passes = [
  { label: "Verification fix 1", ...splitPassOutput(verifyFix) },
  {
    label: "Auto-review fix 1",
    summary: autoReviewFix1,
    addressed: ["[high] Severity mix ignored in `src/a.ts`:12"],
  },
  { label: "Auto-review fix 2", summary: autoReviewFix2 },
];

describe("composeDeliverySummary", () => {
  test("returns the implementation summary unchanged without later passes", () => {
    expect(composeDeliverySummary(implementation, [])).toBe(
      extractImplementationSummary(implementation).trim(),
    );
  });

  test("keeps open review findings from the implementation summary", () => {
    const base = report(`## What changed
Added the widget.
## Verification
- tests pass
## Open review findings
- **high** \`src/a.ts:3\`: Leaks a handle.`);
    const composed = composeDeliverySummary(base, [
      {
        label: "Auto-review fix 1",
        summary: "## What changed\nFixed it.\n## Verification\n- tests pass",
      },
    ]);

    expect(composed).toContain("## Open review findings\n- **high** `src/a.ts:3`: Leaks a handle.");
    expect(parsePrBodySections(composed).verification).not.toContain("Leaks a handle");

    const body = buildPrBody({
      taskKey: "T-1",
      taskSummary: "Add a widget",
      implementationSummary: composed,
    });
    expect(body.match(/## Open review findings/g)).toHaveLength(1);
    expect(body).toContain("Leaks a handle");
  });

  test("keeps open review findings a later pass reported", () => {
    const composed = composeDeliverySummary(implementation, [
      {
        label: "Auto-review fix 1",
        summary:
          "## What changed\nx\n## Verification\n- tests pass\n## Open review findings\n- **medium** `src/b.ts:9`: Missing a test.",
      },
    ]);

    expect(composed).toContain(
      "## Open review findings\n**Auto-review fix 1:**\n- **medium** `src/b.ts:9`: Missing a test.",
    );
    expect(parsePrBodySections(composed).verification).not.toContain("Missing a test");
  });

  test("PR body describes the task and every later pass's changes", () => {
    const body = buildPrBody({
      taskKey: "T-1",
      taskSummary: "Stop the auto-review loop",
      implementationSummary: renderDeliveryOutput(implementation, passes, verifyFix),
    });
    const sections = parsePrBodySections(body);

    expect(sections.why).toContain("finding count stayed flat");
    expect(sections.why).not.toContain("verification review found");
    expect(sections.scope).toContain("the local auto-review loop");
    expect(sections.scope).not.toContain("five verification findings");

    const changed = sections["what-changed"]!;
    expect(changed).toContain("Added a flat-count stop rule");
    expect(changed).toContain("Changes after review");
    expect(changed).toContain(
      "**Verification fix 1:**\nThe stop rule now compares finding identifiers.",
    );
    expect(changed).toContain("unchanged severity mix");
    expect(changed).toContain("Findings addressed:\n- [high] Severity mix ignored");
    expect(changed).toContain("ignores stopwords");
    // Later passes stay inside the template's six sections.
    expect(body.match(/^## /gm)).toHaveLength(6);
  });

  test("a later skipped check or --no-verify is surfaced in the verification notes", () => {
    const verification = parsePrBodySections(
      composeDeliverySummary(implementation, passes),
    ).verification!;
    const caveats = verification.slice(0, verification.indexOf("(including knip): passes"));

    expect(caveats).toContain("Auto-review fix 2: knip could not run in the sandbox");
    expect(caveats).toContain("Auto-review fix 2: Committed with `--no-verify`");
    // The earlier claims stay, followed by every later pass's results.
    expect(verification).toContain("**Auto-review fix 1:**\n- Offline e2e: 3/3 pass");
    expect(verification).toContain("Later entries supersede earlier results");
  });

  test("a check a later pass reran is not reported as not run", () => {
    const verification = parsePrBodySections(
      composeDeliverySummary(implementation, [
        {
          label: "Verification fix 1",
          summary:
            "## What changed\nx\n## Verification\n- Not run: offline e2e\n- knip could not run in the sandbox",
        },
        {
          label: "Auto-review fix 1",
          summary: "## What changed\ny\n## Verification\n- offline e2e: 3/3 pass",
        },
      ]),
    ).verification!;
    const caveats = verification.slice(0, verification.indexOf("(including knip): passes"));

    expect(caveats).not.toContain("offline e2e");
    expect(caveats).toContain("Verification fix 1: knip could not run in the sandbox");
    expect(verification).toContain("**Auto-review fix 1:**\n- offline e2e: 3/3 pass");
  });

  test("a caveat beside a passing check is cleared by a rerun of the skipped check alone", () => {
    const caveatsFor = (earlier: string, later: string) => {
      const verification = parsePrBodySections(
        composeDeliverySummary(implementation, [
          { label: "A 1", summary: `## What changed\nx\n## Verification\n- ${earlier}` },
          { label: "A 2", summary: `## What changed\ny\n## Verification\n- ${later}` },
        ]),
      ).verification!;
      return verification.slice(0, verification.indexOf("(including knip): passes"));
    };

    expect(caveatsFor("lint passes, typecheck skipped", "typecheck passes")).not.toContain(
      "A 1: lint passes, typecheck skipped",
    );
    // Every skipped check in the line must be rerun before the caveat clears.
    expect(caveatsFor("lint skipped, typecheck skipped", "typecheck passes")).toContain(
      "A 1: lint skipped, typecheck skipped",
    );
  });

  test("a short check name is cleared only by a later whole-word mention", () => {
    const verificationFor = (later: string) =>
      parsePrBodySections(
        composeDeliverySummary(implementation, [
          {
            label: "Verification fix 1",
            summary: "## What changed\nx\n## Verification\n- CI not run",
          },
          {
            label: "Auto-review fix 1",
            summary: `## What changed\ny\n## Verification\n- ${later}`,
          },
        ]),
      ).verification!;

    // "ci" inside "specific" is not a mention of CI.
    expect(verificationFor("Fixed a specific case; typecheck passes")).toContain(
      "- Verification fix 1: CI not run",
    );
    expect(verificationFor("CI: green")).not.toContain("- Verification fix 1: CI not run");
    // Path segments still count as mentions.
    const e2e = parsePrBodySections(
      composeDeliverySummary(implementation, [
        {
          label: "Verification fix 1",
          summary: "## What changed\nx\n## Verification\n- e2e not run",
        },
        {
          label: "Auto-review fix 1",
          summary: "## What changed\ny\n## Verification\n- packages/e2e/tests/local: 3/3 pass",
        },
      ]),
    ).verification!;
    expect(e2e).not.toContain("- Verification fix 1: e2e not run");
  });

  test("a later mention without a passing result keeps the caveat at the top", () => {
    const caveatsFor = (earlier: string, later: string) => {
      const verification = parsePrBodySections(
        composeDeliverySummary(implementation, [
          {
            label: "Verification fix 1",
            summary: `## What changed\nx\n## Verification\n- ${earlier}`,
          },
          {
            label: "Auto-review fix 1",
            summary: `## What changed\ny\n## Verification\n- ${later}`,
          },
        ]),
      ).verification!;
      return verification.slice(0, verification.indexOf("(including knip): passes"));
    };

    expect(caveatsFor("offline e2e not run", "offline e2e still needs network, pending")).toContain(
      "- Verification fix 1: offline e2e not run",
    );
    // "not rerun" is a caveat itself, so it is lifted under its own pass.
    const rerun = caveatsFor(
      "typecheck skipped",
      "Typecheck errors remain in unrelated file; not rerun",
    );
    expect(rerun).toContain(
      "- Auto-review fix 1: Typecheck errors remain in unrelated file; not rerun",
    );
    // A passing result in a different clause does not clear the check.
    expect(caveatsFor("offline e2e not run", "lint passes, offline e2e pending")).toContain(
      "- Verification fix 1: offline e2e not run",
    );
    expect(caveatsFor("offline e2e not run", "offline e2e: 3/3 pass")).not.toContain(
      "offline e2e not run",
    );
  });

  test("skipped test counts and negated phrases are not caveats", () => {
    const verification = parsePrBodySections(
      composeDeliverySummary(implementation, [
        {
          label: "Auto-review fix 1",
          summary: [
            "## What changed",
            "x",
            "## Verification",
            "- bun run test passes (3 skipped as todo)",
            "- 12 tests skipped by the runner filter, rest pass",
            "- No tests were not run",
            "- No checks skipped",
            "- lint passes; typecheck skipped",
            "- e2e was not run (no network)",
          ].join("\n"),
        },
      ]),
    ).verification!;
    const caveats = verification.slice(0, verification.indexOf("(including knip): passes"));

    expect(caveats).not.toContain("3 skipped as todo");
    expect(caveats).not.toContain("12 tests skipped");
    expect(caveats).not.toContain("No tests were not run");
    expect(caveats).not.toContain("No checks skipped");
    expect(caveats).toContain("- Auto-review fix 1: lint passes; typecheck skipped");
    expect(caveats).toContain("- Auto-review fix 1: e2e was not run (no network)");
  });

  test("caveats come only from a pass's verification notes", () => {
    const verification = parsePrBodySections(
      composeDeliverySummary(implementation, passes),
    ).verification!;
    expect(verification).not.toContain("Draft PRs are now skipped");
  });

  test("a pass without a summary reports its findings, never its raw output", () => {
    const tail = `${"progress noise ".repeat(400)}\nRan bun run test; e2e skipped.`;
    const summary = composeDeliverySummary(implementation, [
      { label: "Auto-review fix 1", addressed: ["[medium] Missing test"] },
      { label: "Auto-review fix 2", ...splitPassOutput(tail) },
    ]);
    const sections = parsePrBodySections(summary);

    expect(sections["what-changed"]).toContain(
      "**Auto-review fix 1:**\nNo summary reported.\nFindings addressed:\n- [medium] Missing test",
    );
    expect(sections["what-changed"]).toContain("**Auto-review fix 2:**\nNo summary reported.");
    expect(sections["what-changed"]).not.toContain("progress noise");
    expect(sections.verification).toContain(
      "Auto-review fix 2 (unparsed output): Ran bun run test; e2e skipped.",
    );
    expect(sections.verification).toContain("**Auto-review fix 1:**\nNot reported.");
    expect(splitPassOutput(tail).unparsedTail!.length).toBeLessThan(2_100);
    expect(splitPassOutput("   ")).toEqual({});
  });
});

describe("renderDeliveryOutput", () => {
  test("keeps the latest session's outcome marker after the merged summary", () => {
    const output = renderDeliveryOutput(
      implementation,
      passes,
      report("## Why\nx", '<!-- devintern:outcome status=partial reason="e2e flaky" -->'),
    );

    expect(extractImplementationSummary(output)).toBe(
      composeDeliverySummary(implementation, passes),
    );
    expect(parseImplementationOutcome(output)).toEqual({ status: "partial", reason: "e2e flaky" });
  });
});

describe("DeliveryBriefing", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  test("passes through the latest output until a later pass is recorded", () => {
    const briefing = new DeliveryBriefing(implementation);
    expect(briefing.render(implementation)).toBe(implementation);
    expect(briefing.rebase("plan output")).toBe("plan output");
    expect(briefing.render("plan output")).toBe("plan output");
  });

  test("a plan implementation after a repair is recorded as a later pass", () => {
    const briefing = new DeliveryBriefing(implementation);
    briefing.record("Verification fix", verifyFix);
    const plan = report("## What changed\nImplemented the repair plan.\n## Verification\nok");
    expect(briefing.rebase(plan)).toBe(plan);

    const summary = extractImplementationSummary(briefing.render(plan));
    expect(summary).toContain("finding count stayed flat");
    expect(summary).toContain("**Plan implementation 1:**\nImplemented the repair plan.");
  });

  test.each([
    ["remaining work alone", false],
    ["remaining work after a repair pass with no suggestions of its own", true],
  ])("keeps the suggestions block when rewriting for %s", (_name, repaired) => {
    dir = mkdtempSync(join(tmpdir(), "delivery-briefing-"));
    const startedAt = Date.now() - 1_000;
    const block =
      '<!-- devintern:suggestions:start -->\n[{"title":"Add the page","body":"In the site repo.","kind":"task"}]\n<!-- devintern:suggestions:end -->';
    const output = `${implementation}\n<!-- devintern:outcome status=done -->\n${block}`;
    const briefing = new DeliveryBriefing(output, dir);
    if (repaired) briefing.record("Verification fix", verifyFix);

    briefing.setRemainingWork("verify", [
      {
        requirement: "Add the pricing page",
        needs: "other-repository",
        nextStep: "Open a ticket.",
        evidence: { file: "AGENTS.md", quote: "The marketing site lives elsewhere." },
      },
    ]);

    const { fullReport, outcome } = readImplementationReport(dir, startedAt);
    expect(parseRunSuggestions(fullReport ?? "", { runId: 1 }).suggestions).toMatchObject([
      { title: "Add the page" },
    ]);
    expect(outcome?.status).toBe("partial");
  });

  test("rewrites the implementation report the run stage is recorded from", () => {
    dir = mkdtempSync(join(tmpdir(), "delivery-briefing-"));
    const startedAt = Date.now() - 1_000;
    const briefing = new DeliveryBriefing(implementation, dir);

    expect(briefing.record("Verification fix", verifyFix)).toBe(verifyFix);
    briefing.recordAutoReview({
      stopReason: "approved",
      history: [
        {
          iteration: 1,
          feedback: { summary: "", approved: false, items: [] },
          addressed: [
            {
              priority: "high",
              category: "bug",
              file: "src/a.ts",
              line: "12",
              issue: "Severity mix ignored\nmore detail",
              suggestion: "Compare it",
            },
          ],
          fixSummary: autoReviewFix1,
        },
        {
          iteration: 2,
          feedback: { summary: "", approved: false, items: [] },
          addressed: [{ priority: "medium", category: "bug", issue: "Stopwords", suggestion: "" }],
          fixSummary: autoReviewFix2,
        },
        { iteration: 3, feedback: { summary: "", approved: true, items: [] }, addressed: [] },
      ],
    });

    const written = readFileSync(join(dir, "implementation-summary.md"), "utf8");
    expect(written).toBe(briefing.render("ignored once passes exist"));
    expect(written).toContain("**Verification fix 1:**");
    expect(written).toContain("- [high] Severity mix ignored in `src/a.ts`:12");
    expect(written).toContain("**Auto-review fix 2:**");
    expect(written).not.toContain("Auto-review fix 3");

    const stageReport = readImplementationReport(dir, startedAt);
    expect(stageReport.incomplete).toBe(false);
    expect(stageReport.report).toContain("Identifier matching ignores stopwords.");
    expect(stageReport.outcome).toEqual({ status: "done" });
  });
});

describe("--no-verify caveats", () => {
  const caveats = (line: string, branchPublished = false) =>
    deliveredVerificationCaveats(`- ${line}`, { branchPublished });

  test("a commit made without --no-verify is not a caveat", () => {
    expect(caveats("Committed as 73827b9 without `--no-verify`. Not pushed.")).toEqual([]);
    for (const line of [
      "Committed without --no-verify",
      "Did not use --no-verify",
      "didn't use `--no-verify`",
      "No --no-verify",
      "`--no-verify` was not used",
      "--no-verify wasn't needed",
      "--no-verify was not needed",
      "Committed without --no-verify after the hook failed once",
      "Tests pass and I committed without --no-verify",
      "Committed and pushed without --no-verify",
      "The changes were committed without --no-verify",
    ]) {
      expect(caveats(line)).toEqual([]);
    }
  });

  test("a real --no-verify use is still a caveat", () => {
    for (const line of [
      "Committed with `--no-verify`",
      "used --no-verify because the hook failed",
      "Committed with --no-verify, not pushed",
      "Could not commit without `--no-verify`",
      "The hook fails, so the commit was not possible without --no-verify",
      "Can't commit without using --no-verify",
      "unable to commit without --no-verify",
      "the pre-commit hook fails without --no-verify",
      "The hook wouldn\u2019t pass without --no-verify",
      "The commit wasn't possible without --no-verify",
      "It isn\u2019t possible to commit without --no-verify",
      "I was not able to commit without --no-verify",
      "I wasn't able to commit without --no-verify",
      "The commit has not been possible without --no-verify",
      "The hook rejects commits without --no-verify",
      "The hook blocked the commit without --no-verify",
      "The hook refused the commit without --no-verify",
      "Committing without --no-verify failed",
      "The hook does not allow committing without --no-verify",
      "The hook doesn't let me commit without --no-verify",
      "The hook prevented committing without --no-verify",
      "Commits never go through without --no-verify",
      "I did not manage to commit without --no-verify",
      "The commit errored without --no-verify",
      "The hook errors out without --no-verify",
      "Without --no-verify, the commit failed",
      "Without --no-verify the commit fails",
      "Committing without --no-verify timed out",
      "Committing without --no-verify kept failing",
      "I never committed without --no-verify",
      "Nothing can be committed without --no-verify",
      "The commit could not be pushed without --no-verify",
    ]) {
      expect(caveats(line)).toEqual([line]);
    }
  });

  test("a mixed line keeps its real caveat", () => {
    expect(caveats("committed without --no-verify; typecheck did not run")).toEqual([
      "committed without --no-verify; typecheck did not run",
    ]);
  });

  test("a later pass reporting the check again still clears a mixed caveat", () => {
    const verification = [
      "- committed without --no-verify; typecheck did not run",
      "### Verification after review",
      "- typecheck passes",
    ].join("\n");
    expect(deliveredVerificationCaveats(verification)).toEqual([]);
  });

  test("interim push status is dropped only on a published branch", () => {
    const line = "typecheck did not run. Not pushed.";
    expect(caveats(line)).toEqual([line]);
    expect(caveats(line, true)).toEqual(["typecheck did not run."]);
    expect(caveats("knip skipped. I did not push.", true)).toEqual(["knip skipped."]);
    expect(caveats("Committed with --no-verify. Not pushed.", true)).toEqual([
      "Committed with --no-verify.",
    ]);
  });
});

describe("a blocked outcome after auto-review", () => {
  type History = AutoReviewLoopResult["history"];
  const REASON = "the link check failed";
  const blocked = `${implementation}\n<!-- devintern:outcome status=blocked reason="${REASON}" -->`;

  const fix = (fields: Partial<History[number]> = {}): History[number] => ({
    iteration: 1,
    feedback: { summary: "", approved: false, items: [] },
    addressed: [{ priority: "high", category: "bug", issue: "Dead link", suggestion: "" }],
    fixSummary: autoReviewFix1,
    ...fields,
  });

  /** The outcome in the saved report, which must match the PR body's source. */
  function settle(
    history: History,
    stopReason: AutoReviewLoopResult["stopReason"] = "approved",
    prepare: (briefing: DeliveryBriefing) => void = () => {},
    output = blocked,
  ) {
    const dir = mkdtempSync(join(tmpdir(), "delivery-blocked-"));
    try {
      const briefing = new DeliveryBriefing(output, dir);
      prepare(briefing);
      briefing.recordAutoReview({ history, stopReason });
      const { outcome } = readImplementationReport(dir, Date.now() - 1_000);
      expect(parseImplementationOutcome(briefing.render(output))).toEqual(outcome);
      return outcome;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const original = { status: "blocked", reason: REASON } as const;
  const done = { fixOutcome: { status: "done" }, fixCommitted: true } as const;

  test("an approved, committed fix reporting done settles as a plain success", () => {
    const outcome = settle([fix(done)]);
    expect(outcome).toEqual({ status: "done" });
    const { status, reason } = outcomeRunDisposition(outcome);
    expect({ status, reason }).toEqual({ status: "succeeded", reason: undefined });
    expect(deliveryDispositionFailure(status, undefined)).toBeUndefined();
  });

  test("the original stands without a qualifying report", () => {
    expect(settle([fix()])).toEqual(original);
    expect(settle([fix({ ...done, fixCommitted: false })])).toEqual(original);
    expect(settle([fix({ ...done, fixOutcome: { status: "noop" } })])).toEqual(original);
    for (const stopReason of ["no_blocking", "cap", "non_convergent", "branch_mismatch"] as const) {
      expect(settle([fix(done)], stopReason)).toEqual(original);
    }
  });

  test("the latest qualifying report wins, with its own reason", () => {
    const still = { status: "blocked", reason: "the build still fails" } as const;
    expect(settle([fix(done), fix({ fixOutcome: still, fixCommitted: true })])).toEqual(still);
    expect(settle([fix({ fixOutcome: still, fixCommitted: true }), fix(done)])).toEqual({
      status: "done",
    });
    // A later pass without a report does not undo an earlier one.
    expect(settle([fix(done), fix()])).toEqual({ status: "done" });
    // An uncommitted "still blocked" cannot replace the outcome, but it contradicts the "done".
    expect(settle([fix(done), fix({ fixOutcome: still, fixCommitted: false })])).toEqual(original);
    const partial = { status: "partial", reason: "docs are missing" } as const;
    const committedPartial = fix({ fixOutcome: partial, fixCommitted: true });
    expect(settle([committedPartial])).toEqual(partial);
    // An uncommitted "partial" also contradicts a "done", but not a committed "partial".
    const uncommittedPartial = fix({ fixOutcome: partial, fixCommitted: false });
    expect(settle([fix(done), uncommittedPartial])).toEqual(original);
    expect(settle([committedPartial, uncommittedPartial])).toEqual(partial);
    // A committed "done" after it still counts.
    expect(settle([uncommittedPartial, fix(done)])).toEqual({ status: "done" });
  });

  test("work outside the repository keeps the outcome at best partial", () => {
    const outcome = settle([fix(done)], "approved", (briefing) =>
      briefing.setRemainingWork("verify", [
        {
          requirement: "Publish the page",
          needs: "other-repository",
          nextStep: "Publish it",
          evidence: { file: "README.md", quote: "The site lives in another repository" },
        },
      ]),
    );
    expect(outcome).toMatchObject({
      status: "partial",
      reason: expect.stringContaining("work remains outside this repository"),
    });
  });

  test("an implementation that did not report blocked keeps its outcome", () => {
    const partial = `${implementation}\n<!-- devintern:outcome status=partial reason="half" -->`;
    expect(settle([fix(done)], "approved", undefined, partial)).toEqual({
      status: "partial",
      reason: "half",
    });
  });
});
