import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { readImplementationReport } from "../src/lib/agent/implementation-report";
import { withImplementationSummary } from "../src/lib/agent/implementation-summary";
import { SCRATCH_DIR_NOTE } from "../src/lib/prompts/scratch-dir";
import {
  parseRunSuggestions,
  stripSuggestionsBlock,
  SUGGESTIONS_END,
  SUGGESTIONS_MAX_ITEMS,
  SUGGESTIONS_START,
  SUGGESTION_BODY_MAX_LENGTH,
  SUGGESTION_TITLE_MAX_LENGTH,
} from "../src/lib/agent/run-suggestions";
import {
  actOnRunSuggestion,
  initRunSuggestionsSchema,
  listRunSuggestions,
  saveRunSuggestions,
} from "../src/lib/state/run-suggestions";

const summary = (body = "## Why\nReport.") =>
  `<!-- devintern:summary:start -->\n${body}\n<!-- devintern:summary:end -->`;
const block = (items: unknown) =>
  `${SUGGESTIONS_START}\n${JSON.stringify(items)}\n${SUGGESTIONS_END}`;
const item = (extra: Record<string, unknown> = {}) => ({
  title: "Fix the flaky test",
  body: "Run it 20 times and fix the race.",
  kind: "task",
  ...extra,
});
const parse = (output: string, extra: { knownRepos?: string[]; runRepo?: string } = {}) =>
  parseRunSuggestions(output, { runId: 7, ...extra });

describe("parseRunSuggestions", () => {
  test("reads a valid block with stable ids and the run's repo as default", () => {
    const output = `Findings.\n${summary()}\n${block([item(), item({ kind: "note", repo: "web" })])}\n`;
    const { suggestions } = parse(output, { knownRepos: ["api", "web"], runRepo: "api" });
    expect(suggestions).toEqual([
      {
        id: "7-0",
        kind: "task",
        title: "Fix the flaky test",
        body: "Run it 20 times and fix the race.",
        repo: "api",
      },
      { id: "7-1", kind: "note", title: "Fix the flaky test", body: item().body, repo: "web" },
    ]);
  });

  test("accepts a block after the summary and one in a summary-less trailing report", () => {
    expect(parse(`${summary()}\n${block([item()])}\n`).suggestions).toHaveLength(1);
    expect(parse(`work...\n${block([item()])}\n`).suggestions).toHaveLength(1);
  });

  test("ignores a block inside a code fence", () => {
    const output = `Format example:\n\`\`\`\n${block([item()])}\n\`\`\`\n${summary()}`;
    expect(parse(output).suggestions).toEqual([]);
    const tilde = `~~~md\n${block([item()])}\n~~~\n${summary()}`;
    expect(parse(tilde).suggestions).toEqual([]);
  });

  test("ignores a block outside the final report", () => {
    const output = `${block([item()])}\n${summary()}\nDone.`;
    expect(parse(output).suggestions).toEqual([]);
    // A summary block earlier in the transcript does not make later text "final".
    const quoted = `${summary()}\n${block([item()])}\n${summary("## Why\nSecond")}`;
    expect(parse(quoted).suggestions).toEqual([]);
  });

  test("the last block in the final report wins", () => {
    const output = `${summary()}\n${block([item({ title: "old" })])}\n${block([item({ title: "new" })])}`;
    expect(parse(output).suggestions.map((s) => s.title)).toEqual(["new"]);
  });

  test("ignores bad JSON, non-arrays and an unterminated block without throwing", () => {
    for (const body of ["{not json", '{"title":"x"}', '"text"']) {
      const output = `${summary()}\n${SUGGESTIONS_START}\n${body}\n${SUGGESTIONS_END}`;
      const result = parse(output);
      expect(result.suggestions).toEqual([]);
      expect(result.notes.length).toBe(1);
    }
    expect(parse(`${summary()}\n${SUGGESTIONS_START}\n[{"title":"a"`).suggestions).toEqual([]);
  });

  test("drops invalid items but keeps the rest with their original index", () => {
    const output = `${summary()}\n${block([
      item({ kind: "bogus" }),
      item({ title: "Valid" }),
      item({ title: "x".repeat(SUGGESTION_TITLE_MAX_LENGTH + 1) }),
      item({ body: "y".repeat(SUGGESTION_BODY_MAX_LENGTH + 1) }),
      item({ title: "" }),
    ])}`;
    const { suggestions, notes } = parse(output);
    expect(suggestions.map((s) => [s.id, s.title])).toEqual([["7-1", "Valid"]]);
    expect(notes).toHaveLength(4);
  });

  test("keeps a title and body at exactly the limits", () => {
    const output = `${summary()}\n${block([
      item({
        title: "t".repeat(SUGGESTION_TITLE_MAX_LENGTH),
        body: "b".repeat(SUGGESTION_BODY_MAX_LENGTH),
      }),
    ])}`;
    expect(parse(output).suggestions).toHaveLength(1);
  });

  test("keeps at most the first 10 items", () => {
    const items = Array.from({ length: 14 }, (_, index) => item({ title: `Item ${index}` }));
    const { suggestions, notes } = parse(`${summary()}\n${block(items)}`);
    expect(suggestions).toHaveLength(SUGGESTIONS_MAX_ITEMS);
    expect(suggestions.at(-1)?.title).toBe("Item 9");
    expect(notes.join()).toContain("kept the first 10");
  });

  test("ignores an oversized block", () => {
    const huge = Array.from({ length: 10 }, () =>
      item({ body: "z".repeat(SUGGESTION_BODY_MAX_LENGTH) }),
    );
    const padded = `${summary()}\n${SUGGESTIONS_START}\n${JSON.stringify(huge).replace("[", `[${" ".repeat(20_000)}`)}\n${SUGGESTIONS_END}`;
    expect(parse(padded).suggestions).toEqual([]);
  });

  test("an unknown repo falls back to the run's repo with a note", () => {
    const output = `${summary()}\n${block([item({ repo: "nope" })])}`;
    const { suggestions, notes } = parse(output, { knownRepos: ["api"], runRepo: "api" });
    expect(suggestions[0]?.repo).toBe("api");
    expect(notes.join()).toContain('unknown repo "nope"');
  });

  test("tolerates a JSON code fence wrapped around the array inside the markers", () => {
    const output = `${summary()}\n${SUGGESTIONS_START}\n\`\`\`json\n${JSON.stringify([item()])}\n\`\`\`\n${SUGGESTIONS_END}`;
    const { suggestions } = parse(output);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.title).toBe(item().title);
  });
});

describe("stripSuggestionsBlock", () => {
  test("removes the block and collapses the gap", () => {
    const text = `Intro.\n\n${block([item()])}\n\n${summary()}`;
    const stripped = stripSuggestionsBlock(text);
    expect(stripped).not.toContain("devintern:suggestions");
    expect(stripped).not.toContain("Fix the flaky test");
    expect(stripped).toContain("Intro.");
    expect(stripped).toContain("devintern:summary:start");
  });

  test("removes an unterminated block to the end (excerpt cut-off)", () => {
    const text = `Intro.\n${SUGGESTIONS_START}\n[{"title":"cut off`;
    expect(stripSuggestionsBlock(text)).toBe("Intro.");
  });

  test("keeps a block shown inside a code fence", () => {
    const text = `\`\`\`\n${block([item()])}\n\`\`\``;
    expect(stripSuggestionsBlock(text)).toBe(text);
  });

  test("leaves text without a block unchanged", () => {
    expect(stripSuggestionsBlock("plain\nreport")).toBe("plain\nreport");
  });
});

describe("injection and report reading", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of ["DEVINTERN_AUTOMATION_ID", "DEVINTERN_RUN_ORIGIN"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  test("automation runs get the suggestions instructions; other runs do not", () => {
    delete process.env.DEVINTERN_AUTOMATION_ID;
    expect(withImplementationSummary("do it")).not.toContain(SUGGESTIONS_START);
    process.env.DEVINTERN_AUTOMATION_ID = "weekly-audit";
    const prompt = withImplementationSummary("do it");
    expect(prompt).toContain(SUGGESTIONS_START);
    expect(prompt).toContain("Goal outcome");
    expect(prompt).toContain("did not already delegate");
    expect(prompt.split(SCRATCH_DIR_NOTE)).toHaveLength(2);
  });

  describe("readImplementationReport", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "run-suggestions-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    test("shows prose without the block but keeps the whole file for parsing", () => {
      const content = `Prose.\n${block([item()])}\n${summary()}\n`;
      writeFileSync(join(dir, "implementation-summary.md"), content);
      const report = readImplementationReport(dir, 0);
      expect(report.report).not.toContain("devintern:suggestions");
      expect(report.report).toContain("Prose.");
      expect(report.fullReport).toBe(content);
    });
  });
});

describe("run_suggestions storage", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
    initRunSuggestionsSchema(db);
  });
  afterEach(() => db.close());

  const stored = [
    { id: "3-0", kind: "task" as const, title: "A", body: "a", repo: "api" },
    { id: "3-1", kind: "config" as const, title: "B", body: "b" },
  ];

  test("saves per run and lists in report order", () => {
    saveRunSuggestions(db, 3, stored);
    saveRunSuggestions(db, 4, [{ id: "4-0", kind: "note", title: "C", body: "c" }]);
    expect(listRunSuggestions(db, 3).map((s) => [s.id, s.status, s.repo])).toEqual([
      ["3-0", "open", "api"],
      ["3-1", "open", undefined],
    ]);
    expect(listRunSuggestions(db, 4)).toHaveLength(1);
  });

  test("re-saving keeps acted-on suggestions", () => {
    saveRunSuggestions(db, 3, stored);
    actOnRunSuggestion(db, 3, "3-0", { status: "delegated", taskKey: "local-a", actor: "x" });
    saveRunSuggestions(db, 3, stored);
    expect(listRunSuggestions(db, 3).map((s) => s.status)).toEqual(["delegated", "open"]);
  });

  test("dismiss and reopen toggle; delegate is final and idempotent", () => {
    saveRunSuggestions(db, 3, stored);
    const dismissed = actOnRunSuggestion(db, 3, "3-1", {
      status: "dismissed",
      actor: "dashboard:me",
    });
    expect(dismissed).toMatchObject({ status: "dismissed", actedBy: "dashboard:me" });
    expect(dismissed?.actedAt).toBeGreaterThan(0);
    const reopened = actOnRunSuggestion(db, 3, "3-1", { status: "open", actor: "dashboard:me" });
    expect(reopened?.status).toBe("open");
    expect(reopened?.actedBy).toBeUndefined();

    const delegated = actOnRunSuggestion(db, 3, "3-0", {
      status: "delegated",
      taskKey: "local-a",
      actor: "dashboard:me",
    });
    expect(delegated).toMatchObject({ status: "delegated", taskKey: "local-a" });
    expect(
      actOnRunSuggestion(db, 3, "3-0", { status: "delegated", taskKey: "local-b", actor: "x" })
        ?.taskKey,
    ).toBe("local-a");
    expect(() => actOnRunSuggestion(db, 3, "3-0", { status: "dismissed", actor: "x" })).toThrow(
      "already delegated",
    );
    expect(actOnRunSuggestion(db, 3, "9-9", { status: "dismissed", actor: "x" })).toBeNull();
  });
});
