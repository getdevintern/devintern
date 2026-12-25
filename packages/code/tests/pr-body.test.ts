import { describe, expect, test } from "bun:test";
import {
  buildPrBody,
  parsePrBodySections,
  PR_BODY_SECTION_KEYS,
} from "../src/lib/code-host/pr-body";
import { issueInPullRequest } from "../src/lib/code-host/issue-reference";

const headings = (body: string): string[] =>
  body
    .split("\n")
    .filter((line) => line.startsWith("## "))
    .map((line) => line.slice(3));

describe("buildPrBody", () => {
  test("emits every section in template order", () => {
    const body = buildPrBody({ taskKey: "DEV-1", taskSummary: "Add a widget" });

    expect(headings(body)).toEqual([
      "Why",
      "What changed",
      "Scope",
      "Tradeoffs",
      "Blast Radius",
      "Verification",
    ]);
    expect(PR_BODY_SECTION_KEYS).toHaveLength(6);
  });

  test("adds open review findings after the template sections", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      openReviewFindings: "Auto-review stopped early.\n\n- **high** `src/a.ts:3`: Leaks a handle.",
    });

    expect(headings(body).at(-1)).toBe("Open review findings");
    expect(body).toContain(
      "## Open review findings\n\nAuto-review stopped early.\n\n- **high** `src/a.ts:3`: Leaks a handle.\n\n---",
    );
    expect(buildPrBody({ taskKey: "DEV-1", taskSummary: "x" })).not.toContain(
      "Open review findings",
    );
  });

  test("marks sections with no content as N/A", () => {
    const body = buildPrBody({ taskKey: "DEV-1", taskSummary: "Add a widget" });

    expect(body).toContain("## What changed\n\nN/A");
    expect(body).toContain("## Scope\n\nN/A");
    expect(body).toContain("## Tradeoffs\n\nN/A");
    expect(body).toContain("## Blast Radius\n\nN/A");
    expect(body).toContain("## Verification\n\nN/A");
  });

  test("falls back to the task summary for Why", () => {
    const body = buildPrBody({ taskKey: "DEV-1", taskSummary: "Add a widget" });
    expect(body).toContain("## Why\n\nTask DEV-1: Add a widget");
  });

  test("can leave the key out of Why; the footer keeps it", () => {
    const body = buildPrBody({
      taskKey: "try-1-add-a-widget",
      taskSummary: "Add a widget",
      omitKeyFromWhy: true,
      implementationSummary: "## Why\nThere was none.",
    });
    expect(body).toStartWith("## Why\n\nAdd a widget\n\nThere was none.");
    expect(body).toEndWith(" from try-1-add-a-widget");
  });

  test("reuses structured sections from the implementation summary", () => {
    const summary = `## Why
Users cannot undo.
## What changed
- Added an undo stack.
## Scope
Not adding redo.
## Tradeoffs
Chose memory over persistence.
## Blast Radius
Only the editor.
## Verification
- \`bun test\` passed.`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain("## Why\n\nTask DEV-1: Add a widget\n\nUsers cannot undo.");
    expect(body).toContain("## What changed\n\n- Added an undo stack.");
    expect(body).toContain("## Scope\n\nNot adding redo.");
    expect(body).toContain("## Tradeoffs\n\nChose memory over persistence.");
    expect(body).toContain("## Blast Radius\n\nOnly the editor.");
    expect(body).toContain("## Verification\n\n- \`bun test\` passed.");
  });

  test("puts an unstructured summary under What changed", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: "Replaced the parser with a state machine.",
    });

    expect(body).toContain("## What changed\n\nReplaced the parser with a state machine.");
    expect(body).toContain("## Scope\n\nN/A");
  });

  test("maps common heading aliases to template sections", () => {
    const summary = `## Changes Made
Renamed the flag.
### Testing
Ran the CLI end to end.`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain("## What changed\n\nRenamed the flag.");
    expect(body).toContain("## Verification\n\nRan the CLI end to end.");
  });

  test("recognizes hyphenated heading aliases", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: "## Trade-offs\nChose memory over persistence.",
    });

    expect(body).toContain("## Tradeoffs\n\nChose memory over persistence.");
  });

  test("merges In scope and Out of scope instead of dropping one", () => {
    const summary = `## In scope
Only the editor.

## Out of scope
Realtime collaboration.`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain(
      "## Scope\n\n**In scope:**\nOnly the editor.\n\n**Out of scope:**\nRealtime collaboration.",
    );
  });

  test("merges distinct aliases that map to the same section", () => {
    const summary = `## Summary
first pass

## Changes Made
second pass`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain(
      "## What changed\n\n**Summary:**\nfirst pass\n\n**Changes Made:**\nsecond pass",
    );
  });

  test("demotes unrecognized top-level headings kept as content", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: "## Non-goals\nNot doing X.",
    });

    expect(body).toContain("## What changed\n\n**Non-goals**\nNot doing X.");
    expect(body).not.toContain("## Non-goals");
    expect(headings(body)).toHaveLength(6);
  });

  test("includes the attribution footer naming the source task", () => {
    const body = buildPrBody({ taskKey: "DEV-1", taskSummary: "Add a widget" });
    expect(body).toContain(
      "---\n\n🤖 Opened by [DevIntern](https://devintern.com/?ref=pr-footer) from DEV-1",
    );
    expect(body.trimEnd().endsWith("from DEV-1")).toBe(true);
  });

  test("omits the task key from the footer when none exists", () => {
    const body = buildPrBody({ taskKey: "", taskSummary: "Ad-hoc change" });
    expect(
      body.trimEnd().endsWith("🤖 Opened by [DevIntern](https://devintern.com/?ref=pr-footer)"),
    ).toBe(true);
    expect(body).not.toContain(" from");
  });

  test("omits the attribution footer when opted out", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      attribution: false,
    });
    expect(body).not.toContain("Opened by");
    expect(body.trimEnd().endsWith("## Verification\n\nN/A")).toBe(true);
  });

  test("does not duplicate a footer when rebuilding an already-footed body", () => {
    const first = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: "## Verification\n- tests pass",
    });
    const second = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: first,
    });

    expect(second.match(/Opened by \[DevIntern\]/g)).toHaveLength(1);
    expect(second.match(/^---$/gm)).toHaveLength(1);
    expect(second).not.toContain("*This PR was automatically created by @devintern/code*");
  });

  test("keeps open review findings once and out of Verification when rebuilding", () => {
    const first = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: "## Verification\n- tests pass",
      openReviewFindings: "Auto-review stopped early.\n\n- **high** `src/a.ts:3`: Leaks a handle.",
    });
    const second = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: first,
    });

    expect(second.match(/## Open review findings/g)).toHaveLength(1);
    expect(second.match(/Leaks a handle\./g)).toHaveLength(1);
    expect(second).toContain("## Verification\n\n- tests pass");
    expect(second).not.toContain("**Open review findings**");
  });

  test("replaces open review findings when rebuilding with new ones", () => {
    const first = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      openReviewFindings: "- **high** `src/a.ts:3`: Leaks a handle.",
    });
    const second = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: first,
      openReviewFindings: "- **medium** `src/b.ts:9`: Missing a test.",
    });

    expect(second.match(/## Open review findings/g)).toHaveLength(1);
    expect(second).not.toContain("Leaks a handle");
    expect(second).toContain("- **medium** `src/b.ts:9`: Missing a test.");
  });

  test("strips a legacy automatic-creation footer before rebuilding", () => {
    const legacy = `## Why
Old reason

## Verification
- tests pass

---

*This PR was automatically created by @devintern/code*`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: legacy,
    });
    expect(body).not.toContain("automatically created");
    expect(body.match(/Opened by \[DevIntern\]/g)).toHaveLength(1);
  });

  test("keeps leading narrative before a recognized heading under What changed", () => {
    const summary = `Implemented X by rewriting the parser.

## Verification
- tests pass`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain("## What changed\n\nImplemented X by rewriting the parser.");
    expect(body).toContain("## Verification\n\n- tests pass");
  });

  test("merges leading narrative with an explicit What changed section", () => {
    const summary = `Implemented X by rewriting the parser.

## What changed
- Swapped the recursive descent parser.`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain(
      "## What changed\n\nImplemented X by rewriting the parser.\n\n- Swapped the recursive descent parser.",
    );
  });

  test("does not treat headings inside fenced code blocks as sections", () => {
    const summary = `## What changed
Here is the example:

\`\`\`ts
## Verification
const x = 1;
\`\`\`

Done.

## Verification
- tests pass`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain("## What changed\n\nHere is the example:");
    expect(body).toContain("## Verification\n\n- tests pass");
    expect(body).not.toContain("## Verification\n\n## Verification");
    expect(body).toContain("```ts\n## Verification\nconst x = 1;\n```");
  });

  test("keeps unrecognized headings inside the section they appear in", () => {
    const summary = `## What changed
Did A.
### Notes
Some important note.
## Verification
Tests pass.`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain("## What changed\n\nDid A.\n### Notes\nSome important note.");
    expect(body).toContain("## Verification\n\nTests pass.");
  });

  test("keeps the first occurrence of a duplicated section heading", () => {
    const summary = `## What changed
first pass

## What changed
second pass`;

    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: summary,
    });

    expect(body).toContain("## What changed\n\nfirst pass");
    expect(body).not.toContain("second pass");
  });

  test("keeps the task reference when the summary supplies a Why section", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: "## Why\nUsers cannot undo.",
    });

    expect(body).toContain("## Why\n\nTask DEV-1: Add a widget\n\nUsers cannot undo.");
  });

  test("falls back to the task summary for Why with special characters", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Handle OAuth2: tokens & refresh (v2) #42",
    });

    expect(body).toContain("## Why\n\nTask DEV-1: Handle OAuth2: tokens & refresh (v2) #42");
  });
});

describe("issue references", () => {
  const issue = { number: 262, projectPath: "acme/app", sameRepository: true };
  const input = { taskKey: "262", taskSummary: "Add a line to SCOUT.md", issue };
  const closing = /(?:clos|fix|resolv|implement)\w*:?\s+(?:[\w./-]+)?#\d+/gi;
  const marker = (text: string) => `<!-- devintern:outcome status=${text} -->`;

  test("closes the issue from a PR in its own repository", () => {
    const body = buildPrBody(input);
    expect(body).toStartWith("## Why\n\nCloses #262: Add a line to SCOUT.md\n");
    expect(body).toEndWith("from #262");
  });

  test.each([
    ["remaining work", "## Remaining work outside this repository\n- Deploy the API"],
    ["a partial outcome", `## Why\nx\n${marker('partial reason="no docs"')}`],
    ["a blocked outcome", `## Why\nx\n${marker("blocked")}`],
  ])("keeps the issue open on %s", (_name, implementationSummary) => {
    const body = buildPrBody({ ...input, implementationSummary });
    expect(body).toContain("## Why\n\nPart of #262: Add a line");
    expect(body.match(closing)).toBeNull();
    // Rebuilding loses the outcome marker, but not what it said.
    const rebuilt = buildPrBody({ ...input, implementationSummary: body });
    expect(rebuilt.match(/Part of #262/g)).toHaveLength(1);
    expect(rebuilt.match(closing)).toBeNull();
  });

  test("a gate failure that predates the change still closes the issue", () => {
    const implementationSummary = marker('partial reason="pre-existing on base: lint"');
    expect(buildPrBody({ ...input, implementationSummary })).toContain("Closes #262:");
  });

  test("names an issue of another repository in full, without closing it", () => {
    const body = buildPrBody({ ...input, issue: { ...issue, sameRepository: false } });
    expect(body).toContain("## Why\n\nTask acme/app#262: Add a line");
    expect(body.match(closing)).toBeNull();
    expect(body).toEndWith("from 262");
  });

  test("neither the title nor the agent's text can close another issue", () => {
    const body = buildPrBody({
      ...input,
      taskSummary: "Fixes #1 in the parser",
      implementationSummary:
        "## Why\nFixes #2.\n## What changed\nresolves acme/app#3, closes: https://github.com/acme/app/issues/4",
      openReviewFindings: "- fixed #5",
    });
    expect(body.match(closing)).toEqual(["Closes #262"]);
    expect(body).not.toMatch(/closes: https/);
    expect(body).toContain("ixes #2.");
  });

  test("rebuilding keeps one reference, one footer and one stacked note", () => {
    const stacked = {
      ...input,
      taskSummary: "Fix the parser",
      stackedOn: { taskKey: "261", branch: "feature/261", prNumber: 9 },
      openReviewFindings: "- **high** Leaks a handle.",
      implementationSummary: "## Why\nIt was wrong.",
    };
    const first = buildPrBody(stacked);
    const { openReviewFindings: _, ...rest } = stacked;
    expect(buildPrBody({ ...rest, implementationSummary: first })).toBe(first);
    expect(first).toContain("Review and merge #9 first.\n\nCloses #262: ");
  });

  test("a confidential body gains only the reference", () => {
    const body = buildPrBody({ ...input, confidential: true });
    expect(body).toContain("Closes #262\n\nTask 262 is confidential");
    expect(body).not.toContain("SCOUT");
    const partial = buildPrBody({
      ...input,
      confidential: true,
      implementationSummary: marker("partial"),
    });
    expect(partial).toContain("Part of #262\n\n");
    expect(partial).not.toContain("Closes");
  });

  test("a numeric key without an issue stays plain text", () => {
    const body = buildPrBody({ taskKey: "262", taskSummary: "Fixes #1" });
    expect(body).toContain("Task 262: Fixes #1");
    expect(body).toEndWith("from 262");
    expect(body).not.toContain("#262");
  });
});

describe("issueInPullRequest", () => {
  const github = { provider: "github", instanceUrl: "https://github.com" } as const;
  const gitlab = { provider: "gitlab", instanceUrl: "https://gitlab.example.com" } as const;

  test("compares host and project, ignoring case", () => {
    const issue = { ...github, projectPath: "Acme/App", number: 5 };
    expect(issueInPullRequest(issue, { ...github, projectPath: "acme/app" })).toMatchObject({
      sameRepository: true,
    });
    expect(issueInPullRequest(issue, { ...github, projectPath: "acme/api" })).toMatchObject({
      sameRepository: false,
    });
  });

  test("an issue on another host has no reference", () => {
    const issue = { ...gitlab, projectPath: "acme/app", number: 5 };
    expect(issueInPullRequest(issue, { ...github, projectPath: "acme/app" })).toBeUndefined();
    expect(
      issueInPullRequest(issue, {
        provider: "gitlab",
        instanceUrl: "https://gitlab.com",
        projectPath: "acme/app",
      }),
    ).toBeUndefined();
    expect(issueInPullRequest(undefined, { ...github, projectPath: "acme/app" })).toBeUndefined();
  });
});

describe("parsePrBodySections", () => {
  test("returns an empty object for missing or empty input", () => {
    expect(parsePrBodySections(undefined)).toEqual({});
    expect(parsePrBodySections("")).toEqual({});
  });

  test("ignores headings that do not map to a template section", () => {
    expect(parsePrBodySections("## Random\ncontent")).toEqual({});
  });

  test("ignores headings inside fenced code blocks", () => {
    const sections = parsePrBodySections("```md\n## Verification\nstill code\n```");

    expect(sections).toEqual({});
  });

  test("does not include leading narrative in parsed sections", () => {
    const sections = parsePrBodySections("Preamble text\n## Verification\ndone");

    expect(sections).toEqual({ verification: "done" });
  });

  test("merges multiple headings that map to one section", () => {
    const sections = parsePrBodySections("## In scope\nA\n\n## Out of scope\nB");

    expect(sections).toEqual({ scope: "**In scope:**\nA\n\n**Out of scope:**\nB" });
  });

  test("does not parse the attribution footer as section content", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: "## Verification\n- tests pass",
    });
    const sections = parsePrBodySections(body);

    expect(sections.verification).toBe("- tests pass");
    expect(JSON.stringify(sections)).not.toContain("Opened by");
  });

  test("does not fold open review findings into Verification", () => {
    const body = buildPrBody({
      taskKey: "DEV-1",
      taskSummary: "Add a widget",
      implementationSummary: "## Verification\n- tests pass",
      openReviewFindings: "- **high** `src/a.ts:3`: Leaks a handle.",
    });
    const sections = parsePrBodySections(body);

    expect(sections.verification).toBe("- tests pass");
    expect(JSON.stringify(sections)).not.toContain("Leaks a handle");
    expect(JSON.stringify(sections)).not.toContain("Open review findings");
  });
});
