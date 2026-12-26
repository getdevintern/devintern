import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { readAdvisor } from "../src/lib/advisor/evaluate";
import type { AutomationResult } from "../src/lib/advisor/types";
import { loadCatalogPack } from "../src/lib/automation/catalog";
import { installCatalogPack } from "../src/lib/automation/install";
import { readStats } from "../src/lib/observability/dashboard-stats";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { runWorkerAdviseAction } from "../src/lib/worker/advise-command";
import { renderAdvisor } from "../src/lib/worker/dashboard-read-advisor";
import { AdvisorFixture, DAY, HOUR, NOW } from "./advisor-fixture";

const TOML = `[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"
`;
const KEY = "automation-result:docs-drift";

let fixture: AdvisorFixture;
let nextPr = 1;

beforeEach(() => {
  fixture = new AdvisorFixture(TOML);
  // Creates `agent_prs`, as the worker does.
  new WorkerState(fixture.dbPath).close();
});
afterEach(() => fixture.dispose());

const configPath = () => join(fixture.workspaceDir, "workspace.toml");
const add = (packId: string, ago: number, options: { repo?: string; id?: string } = {}) =>
  installCatalogPack({
    workspaceDir: fixture.workspaceDir,
    pack: loadCatalogPack(packId),
    repo: "web",
    now: NOW - ago,
    ...options,
  });
/** A run that opened a PR in this state; `untracked` is not in the registry. */
function runWithPr(automation: string, ago: number, state: string): void {
  const number = nextPr++;
  const url = `https://github.com/acme/web/pull/${number}`;
  const id = fixture.run({ origin: "scheduled", automation_id: automation, ago });
  fixture.db.run("UPDATE runs SET pr_url = ?, pr_number = ? WHERE id = ?", [url, number, id]);
  if (state === "untracked") return;
  fixture.insert("agent_prs", {
    provider: "github",
    instance_url: "https://github.com",
    project_path: "acme/web",
    change_number: number,
    web_url: url,
    repo: "acme/web",
    pr_number: number,
    state: state === "open" ? "open" : "closed",
    close_reason: state === "open" ? null : state,
    merged_at: state === "merged" ? NOW : null,
    created_at: NOW - ago,
    updated_at: NOW - ago,
  });
}
const idle = (automation: string, ago = HOUR, status = "succeeded") =>
  fixture.run({ origin: "scheduled", automation_id: automation, ago, status });
const results = (all = false, now = NOW): AutomationResult[] =>
  readAdvisor({ ...fixture.target, now }, { all }).results ?? [];
const lines = () => results().map(({ title, detail }) => `${title}: ${detail}`);

describe("counting", () => {
  test("counts what an added automation delivered, runs before the install excluded", () => {
    add("docs-drift", 20 * DAY);
    runWithPr("docs-drift", 21 * DAY, "merged");
    for (const state of ["merged", "merged", "merged", "open"]) {
      runWithPr("docs-drift", 5 * DAY, state);
    }
    expect(results()).toEqual([
      {
        key: KEY,
        status: "open",
        automationId: "docs-drift",
        packId: "docs-drift",
        repo: "web",
        addedAt: NOW - 20 * DAY,
        title: "Docs drift on web",
        detail: "3 PRs merged, 1 open",
        runs: 4,
        finishedRuns: 4,
        failed: 0,
        prs: 4,
        mergedPrs: 3,
        openPrs: 1,
        tasks: 0,
      },
    ]);
  });

  test("matches the Statistics page when every run is later than the install", () => {
    // `readStats` uses the wall clock.
    const now = Date.now();
    installCatalogPack({
      workspaceDir: fixture.workspaceDir,
      pack: loadCatalogPack("docs-drift"),
      repo: "web",
      now: now - 7 * DAY,
    });
    const shift = NOW - now;
    runWithPr("docs-drift", shift + 2 * DAY, "merged");
    runWithPr("docs-drift", shift + DAY, "closed");
    idle("docs-drift", shift + HOUR, "failed");
    const parent = idle("docs-drift", shift + HOUR, "in_progress");
    // Interrupted by a clean stop: its work resumed in another run.
    fixture.run({
      origin: "scheduled",
      automation_id: "docs-drift",
      ago: shift + HOUR,
      status: "failed",
      clean_stop: 1,
    });
    // Another origin is no run of the automation on either page.
    fixture.run({ origin: "estimate", automation_id: "docs-drift", ago: shift + HOUR });
    fixture.insert("run_outputs", {
      run_id: parent,
      kind: "injected_task",
      ref_key: "7",
      data: JSON.stringify({
        kind: "injected_task",
        id: 7,
        taskKey: "local-x",
        repo: "web",
        title: "X",
      }),
      created_at: now,
    });
    const store = new RunStore(fixture.dbPath);
    const state = new WorkerState(fixture.dbPath);
    try {
      const [row] = readStats(store, state, 7 * DAY).automations ?? [];
      const [result] = results(false, now);
      expect(row).toMatchObject({ runs: 4, failed: 1, prs: 2, mergedPrs: 1 });
      expect(result).toMatchObject({
        runs: row!.runs,
        failed: row!.failed,
        prs: row!.prs,
        mergedPrs: row!.mergedPrs,
        tasks: row!.tasks,
        finishedRuns: 3,
      });
    } finally {
      store.close();
      state.close();
    }
  });

  test("says neutrally when there is nothing, and never calls an unknown PR closed", () => {
    add("docs-drift", 9 * DAY);
    idle("docs-drift");
    idle("docs-drift", HOUR, "failed");
    add("review-lessons", 8 * DAY);
    runWithPr("review-lessons", DAY, "closed");
    runWithPr("review-lessons", DAY, "untracked");
    expect(lines()).toEqual([
      "Review lessons on web: 1 PR closed without merging, 1 in an unknown state",
      "Docs drift on web: 2 runs, 1 failed, no PRs or delegated tasks",
    ]);
  });

  test("one finished run is too few, and one in progress does not count as finished", () => {
    add("docs-drift", 9 * DAY);
    idle("docs-drift");
    idle("docs-drift", HOUR, "in_progress");
    expect(results()).toEqual([]);
    idle("docs-drift");
    expect(results()).toMatchObject([{ runs: 3, finishedRuns: 2 }]);
  });
});

describe("which automations", () => {
  test("only ones added in the last 60 days, the 3 newest", () => {
    for (const [index, pack] of [
      "ci-red-fixer",
      "dependency-security",
      "docs-drift",
      "review-lessons",
      "flaky-test-finder",
    ].entries()) {
      add(pack, (61 - index) * DAY);
      idle(pack);
      idle(pack);
    }
    expect(results().map(({ automationId }) => automationId)).toEqual([
      "flaky-test-finder",
      "review-lessons",
      "docs-drift",
    ]);
    expect(results(true)).toHaveLength(3);
  });

  test("an install without a date, or by prompt text only, is not guessed", () => {
    add("docs-drift", DAY);
    idle("docs-drift");
    idle("docs-drift");
    expect(results()).toHaveLength(1);
    const text = readFileSync(configPath(), "utf8");
    writeFileSync(configPath(), text.replace(/ Added \S+Z\./, ""));
    expect(readFileSync(configPath(), "utf8")).toContain('"docs-drift" (version 1). Find');
    expect(results()).toEqual([]);
    writeFileSync(configPath(), text.replace(/# Installed.*\n/, ""));
    expect(results()).toEqual([]);
    writeFileSync(configPath(), text.replace(/Added \S+Z/, "Added 2026-99-99T00:00:00Z"));
    expect(results()).toEqual([]);
  });

  test("a removed automation is gone; a paused one still shows what it did", () => {
    add("docs-drift", DAY);
    idle("docs-drift");
    idle("docs-drift");
    writeFileSync(
      configPath(),
      readFileSync(configPath(), "utf8").replace("enabled = true", "enabled = false"),
    );
    expect(results()).toHaveLength(1);
    writeFileSync(configPath(), TOML);
    expect(results()).toEqual([]);
  });

  test("a database or configuration that cannot be read costs only this field", () => {
    add("docs-drift", DAY);
    fixture.db.run("DROP TABLE agent_prs");
    const report = readAdvisor(fixture.target);
    expect(report).not.toHaveProperty("results");
    expect(report.findings).toEqual([]);
    appendFileSync(configPath(), "[");
    expect(readAdvisor(fixture.target)).not.toHaveProperty("results");
  });
});

describe("dismissing", () => {
  function advise(action: "dismiss" | "reopen" | "fixed", ...args: string[]) {
    let stdout = "";
    const io = {
      stdout: (text: string) => void (stdout += text),
      stderr: () => undefined,
    };
    const code = runWorkerAdviseAction(
      action,
      [KEY, ...args, "--workspace", fixture.workspaceDir],
      io,
    );
    return { code, stdout };
  }

  test("lasts until it is reopened or the pack is added again", () => {
    // The command evaluates at the wall clock.
    const added = NOW - Date.now() + DAY;
    add("docs-drift", added);
    idle("docs-drift", added - HOUR);
    idle("docs-drift", added - HOUR);
    const now = Date.now();
    expect(results(false, now)).toHaveLength(1);

    const dismissed = advise("dismiss", "--reason", "Seen", "--json");
    expect(dismissed.code).toBe(0);
    expect(JSON.parse(dismissed.stdout)).toMatchObject({
      result: { key: KEY, status: "dismissed", dismissedReason: "Seen" },
    });
    expect(results(false, now)).toEqual([]);
    expect(results(true, now)).toMatchObject([{ status: "dismissed", dismissedReason: "Seen" }]);

    expect(advise("reopen").stdout).toContain(`${KEY} is now open`);
    expect(results(false, now)).toMatchObject([{ status: "open" }]);

    advise("dismiss");
    const again = new Date(now - DAY + 60_000).toISOString().replace(/\.\d+Z/, "Z");
    const text = readFileSync(configPath(), "utf8");
    writeFileSync(configPath(), text.replace(/Added \S+Z/, `Added ${again}`));
    expect(results(false, now)).toMatchObject([{ status: "open" }]);
  });

  test("a result is no problem to fix, and an unknown key is not found", () => {
    const fixed = advise("fixed", "--json");
    expect(fixed.code).toBe(1);
    expect(JSON.parse(fixed.stdout)).toMatchObject({
      errorCode: "invalid_arguments",
      error: `"${KEY}" is a result, not a problem to mark as fixed`,
    });
    const missing = advise("dismiss", "--json");
    expect(JSON.parse(missing.stdout)).toMatchObject({ errorCode: "not_found" });
  });
});

test("the text output has one line per result with its key", () => {
  add("docs-drift", 18 * DAY);
  runWithPr("docs-drift", DAY, "merged");
  runWithPr("docs-drift", DAY, "open");
  const text = renderAdvisor(readAdvisor(fixture.target));
  expect(text).toContain("📊 Docs drift on web: 1 PR merged, 1 open, since 2 November\n");
  expect(text).toContain(`   Key:  ${KEY}`);
});
