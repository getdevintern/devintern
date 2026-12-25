/**
 * Comparison of a routing split's models: which tasks take part, how they are
 * attributed and counted, the stats body, and the text.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { RunModelRouting } from "../src/lib/agent/model-routing";
import { DashboardData, handleStats } from "../src/lib/observability/dashboard-api";
import type {
  SplitComparison,
  SplitComparisons,
} from "../src/lib/observability/dashboard-split-comparison";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import type { AgentUsageStep, RunAgentUsage } from "../src/lib/state/run-agent-usage";
import { RunStore } from "../src/lib/state/run-store";
import type { RunMeta, RunStatus } from "../src/lib/state/run-types";
import { WorkerState } from "../src/lib/state/worker-state";
import { renderSplitComparisons } from "../src/lib/worker/dashboard-read-split-comparison";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.now();
const REPO = "acme/web";
const EVEN = { opus: 50, sonnet: 50 };

let dir: string;
let dbPath: string;
let runs: RunStore;
let state: WorkerState;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "split-comparison-"));
  dbPath = join(dir, "queue.db");
  runs = new RunStore(dbPath);
  state = new WorkerState(dbPath);
  db = new Database(dbPath);
});

afterEach(() => {
  db.close();
  state.close();
  runs.close();
  rmSync(dir, { recursive: true, force: true });
});

function split(model: string, overrides: Partial<RunModelRouting> = {}): RunModelRouting {
  return { rule: "trial", model, harness: "claude-code", split: true, weights: EVEN, ...overrides };
}

interface RunOptions {
  at?: number;
  status?: RunStatus;
  decision?: RunModelRouting;
  meta?: Partial<RunMeta>;
}

function run(taskKey: string | undefined, options: RunOptions = {}): number {
  const { at = NOW - 2 * HOUR, status = "succeeded", decision, meta } = options;
  const id = runs.createRun({
    origin: "task",
    harness: "claude-code",
    repo: REPO,
    taskKey,
    ...meta,
  });
  const finishedAt = status === "in_progress" ? null : at + HOUR;
  db.run("UPDATE runs SET started_at = ?, finished_at = ?, status = ? WHERE id = ?", [
    at,
    finishedAt,
    status,
    id,
  ]);
  if (decision) expect(runs.modelRouting.set(id, decision)).toBe(true);
  return id;
}

function call(
  runId: number,
  step: AgentUsageStep,
  options: Partial<Pick<RunAgentUsage, "harness" | "model" | "usage" | "durationMs">> = {},
): void {
  const { harness = "claude-code", model, usage, durationMs = MIN } = options;
  const id = runs.agentUsage.start({ runId, step, harness, model }, NOW - HOUR);
  if (id === undefined) throw new Error("usage row not written");
  runs.agentUsage.finish(id, { durationMs, usage });
}

function verdict(runId: number, approved: boolean): void {
  runs.addStage(runId, "verify", "succeeded", "", JSON.stringify({ approved }));
}

function openPr(prNumber: number, runId: number, lines?: number): void {
  const webUrl = `https://github.com/${REPO}/pull/${prNumber}`;
  state.recordAgentChangeRequest(
    {
      provider: "github",
      instanceUrl: "https://github.com",
      projectPath: REPO,
      number: prNumber,
      webUrl,
    },
    { changedLines: lines },
  );
  db.run("UPDATE agent_prs SET created_at = ? WHERE pr_number = ?", [NOW - HOUR, prNumber]);
  db.run("UPDATE runs SET pr_number = ?, pr_url = ? WHERE id = ?", [prNumber, webUrl, runId]);
}

function comparisons(window = "7d"): SplitComparisons | undefined {
  const data = new DashboardData({ dbPath, workspaceDir: dir, workingDir: dir, logDirs: [] });
  const { body } = handleStats(data, new URLSearchParams({ window }));
  // As it travels over HTTP.
  const wire = JSON.parse(JSON.stringify(body)) as {
    stats: { splitComparisons?: SplitComparisons };
  };
  return wire.stats.splitComparisons;
}

function rule(id = "trial", window?: string): SplitComparison {
  const found = comparisons(window)?.rules.find((comparison) => comparison.rule === id);
  if (!found) throw new Error(`no comparison for ${id}`);
  return found;
}

function model(name: string, comparison = rule()) {
  const found = comparison.models.find((row) => row.model === name);
  if (!found) throw new Error(`no row for ${name}`);
  return found;
}

function assigned(comparison = rule()): [string, number][] {
  return comparison.models.map((row) => [row.model, row.tasks]);
}

describe("stats body", () => {
  test("counts every assigned task of a model, with and without a PR", () => {
    const merged = run("T-1", { decision: split("opus") });
    call(merged, "implement", { model: "opus", durationMs: 10 * MIN });
    verdict(merged, false);
    verdict(merged, true);
    openPr(1, merged, 120);
    state.markAgentPrClosed(REPO, 1, "merged", { mergedAt: NOW });
    run(undefined, { at: NOW, meta: { origin: "ci_fix", prNumber: 1 } });
    const closed = run("T-2", { decision: split("opus") });
    call(closed, "implement", { model: "opus", durationMs: 20 * MIN });
    verdict(closed, true);
    openPr(2, closed, 500);
    state.markAgentPrClosed(REPO, 2, "closed");
    run(undefined, { at: NOW, meta: { origin: "pr_mention", prNumber: 2 } });
    const failed = run("T-3", { decision: split("opus"), status: "failed" });
    call(failed, "implement", { model: "opus", durationMs: 60 * MIN });
    verdict(failed, false);
    run("T-4", { decision: split("opus"), status: "in_progress" });
    run("T-5", { decision: split("opus"), status: "deferred" });
    // Neither a task no rule routed nor one a fixed rule routed takes part.
    call(run("T-6"), "implement", { model: "opus" });
    run("T-7", { decision: { ...split("opus"), split: false, weights: undefined } });

    const pr = { unknownOutcome: 0, open: 0 };
    const small = {
      ...pr,
      prs: 1,
      merged: 1,
      closed: 0,
      ciFixPrs: 1,
      feedbackPrs: 0,
      verify: { prs: 1, rounds: 2 },
      timeToMerge: { prs: 1, medianMs: 2 * HOUR },
    };
    const large = {
      ...pr,
      prs: 1,
      merged: 0,
      closed: 1,
      ciFixPrs: 0,
      feedbackPrs: 1,
      verify: { prs: 1, rounds: 1 },
      timeToMerge: { prs: 0, medianMs: null },
    };
    expect(comparisons()).toEqual({
      minFinishedTasks: 30,
      rules: [
        {
          rule: "trial",
          weights: [EVEN],
          tooFewTasks: true,
          models: [
            {
              harness: "claude-code",
              model: "opus",
              tasks: 5,
              running: 2,
              withoutPr: 1,
              withPr: 2,
              switched: { tasks: 0, known: 3 },
              verify: { tasks: 3, firstApproved: 1, rounds: 4 },
              implementation: { tasks: 3, medianMs: 20 * MIN },
              prs: {
                ...pr,
                prs: 2,
                merged: 1,
                closed: 1,
                ciFixPrs: 1,
                feedbackPrs: 1,
                verify: { prs: 2, rounds: 3 },
                timeToMerge: { prs: 1, medianMs: 2 * HOUR },
                bySize: [
                  { size: "up-to-150", ...small },
                  { size: "401-900", ...large },
                ],
              },
              tokensPerMergedPr: [{ harness: "claude-code", mergedPrs: 1, prsWithTokens: 0 }],
            },
            // Offered by the split, but no task got it.
            expect.objectContaining({
              model: "sonnet",
              tasks: 0,
              verify: { tasks: 0, firstApproved: 0, rounds: 0 },
              implementation: { tasks: 0, medianMs: null },
              tokensPerMergedPr: [],
            }),
          ],
        },
      ],
    });
  });

  test("is absent without split decisions in the window, and on older databases", () => {
    call(run("T-1"), "implement", { model: "opus" });
    run("T-2", { decision: { ...split("opus"), split: false, weights: undefined } });
    run("T-3", { decision: split("opus"), at: NOW - 20 * DAY });
    expect(comparisons("7d")).toBeUndefined();
    expect(assigned(rule("trial", "30d"))).toEqual([
      ["opus", 1],
      ["sonnet", 0],
    ]);
    db.run("DROP TABLE run_agent_usage");
    expect(model("opus", rule("trial", "30d")).switched).toEqual({ tasks: 0, known: 0 });
    db.run("ALTER TABLE runs DROP COLUMN model_split");
    expect(comparisons("30d")).toBeUndefined();
  });

  test("shows each rule by its records; the config is not read", () => {
    run("T-1", { decision: split("opus", { rule: "removed" }) });
    run("T-2", { decision: split("haiku", { rule: "current", weights: { haiku: 1 } }) });
    expect(comparisons()?.rules.map(({ rule: id }) => id)).toEqual(["current", "removed"]);
  });

  test("lists every set of weights that assigned the tasks", () => {
    const later = { opus: 20, sonnet: 80 };
    run("T-1", { decision: split("opus") });
    run("T-2", { decision: split("sonnet", { weights: { sonnet: 50, opus: 50 } }) });
    expect(rule().weights).toEqual([EVEN]);
    run("T-3", { decision: split("sonnet", { weights: later }) });
    expect(rule().weights).toEqual([EVEN, later]);
  });

  test("needs 30 finished tasks for every model", () => {
    for (let index = 0; index < 30; index += 1) {
      run(`A-${index}`, { decision: split("opus"), status: "failed" });
      if (index > 0) run(`B-${index}`, { decision: split("sonnet") });
    }
    run("B-running", { decision: split("sonnet"), status: "in_progress" });
    expect(rule().tooFewTasks).toBe(true);
    run("B-last", { decision: split("sonnet") });
    expect(rule().tooFewTasks).toBe(false);
  });
});

describe("attribution", () => {
  test("a task stays with its assigned model when another one implements it", () => {
    const failover = run("T-1", { decision: split("opus") });
    call(failover, "implement", { model: "opus" });
    call(failover, "implement", { harness: "codex", model: "gpt" });
    openPr(1, failover);
    // A `Model:` line added after the first run.
    run("T-2", { decision: split("opus"), status: "failed", at: NOW - 5 * HOUR });
    call(run("T-2"), "implement", { model: "sonnet" });
    call(run("T-3", { decision: split("opus") }), "implement", { model: "opus" });
    // The harness named no model, so nobody knows whether it was the assigned one.
    call(run("T-4", { decision: split("opus") }), "implement");
    expect(assigned()).toEqual([
      ["opus", 4],
      ["sonnet", 0],
    ]);
    expect(model("opus")).toMatchObject({ switched: { tasks: 2, known: 3 }, prs: { prs: 1 } });
  });

  test("several runs of a task count once, by the first decision", () => {
    const first = run("T-1", { decision: split("opus"), status: "failed", at: NOW - 9 * HOUR });
    call(first, "implement", { model: "opus", durationMs: 5 * MIN });
    verdict(first, false);
    const deferred = run("T-1", {
      decision: split("opus"),
      status: "deferred",
      at: NOW - 7 * HOUR,
    });
    call(deferred, "implement", { model: "opus", durationMs: 7 * MIN });
    // The first model was no longer offered.
    const last = run("T-1", { decision: split("sonnet", { rule: "other" }) });
    call(last, "implement", { model: "sonnet", durationMs: 9 * MIN });
    verdict(last, true);
    openPr(1, last);
    expect(comparisons()?.rules).toHaveLength(1);
    expect(model("opus")).toMatchObject({
      tasks: 1,
      withPr: 1,
      withoutPr: 0,
      switched: { tasks: 1, known: 1 },
      verify: { tasks: 1, firstApproved: 0, rounds: 2 },
      implementation: { tasks: 1, medianMs: 21 * MIN },
      prs: { prs: 1 },
    });
    // The window is about the first decision, not the latest run.
    db.run("UPDATE runs SET started_at = ? WHERE id = ?", [NOW - 20 * DAY, first]);
    expect(comparisons("7d")).toBeUndefined();
  });

  test("a task a fixed rule routed first is not part of a later split", () => {
    const fixed = { ...split("opus"), split: false, weights: undefined };
    run("T-1", { decision: fixed, at: NOW - 5 * HOUR });
    run("T-1", { decision: split("sonnet") });
    expect(comparisons()).toBeUndefined();
  });

  test("a PR implemented before the decision is not credited to the split", () => {
    const before = run("T-1", { at: NOW - 5 * HOUR });
    call(before, "implement", { model: "haiku" });
    openPr(1, before);
    call(run("T-1", { decision: split("opus") }), "implement", { model: "opus" });
    expect(model("opus")).toMatchObject({ tasks: 1, withoutPr: 1, prs: { prs: 0 } });
  });

  test("the same key in another repository, or of an older ad-hoc task, is another task", () => {
    run("T-1", { decision: split("opus") });
    run("T-1", { decision: split("sonnet"), meta: { repo: "acme/api" } });
    const local = { origin: "local" } as const;
    run("local-fix", { decision: split("opus"), at: NOW - 9 * HOUR, meta: local });
    run("local-fix", { decision: split("opus"), meta: local });
    expect(assigned()).toEqual([
      ["opus", 2],
      ["sonnet", 1],
    ]);
    const queue = new InjectedTaskStore(dbPath);
    queue.enqueue({
      taskKey: "local-fix",
      repo: "web",
      title: "Fix",
      body: "",
      taskFile: join(dir, "local-fix.md"),
      createdAt: NOW - 3 * HOUR,
    });
    queue.close();
    expect(assigned()).toEqual([
      ["opus", 3],
      ["sonnet", 1],
    ]);
  });
});

describe("text output", () => {
  const text = () => renderSplitComparisons(comparisons()).join("\n");
  const cells = () =>
    text()
      .split("\n")
      .map((line) => line.split(/ {2,}/));

  test("shows counts beside rates, the notes, and tokens with unknown counts", () => {
    const usage = { inputTokens: 1_000, outputTokens: 10, cachedInputTokens: 5_000 };
    const first = run("T-1", { decision: split("opus") });
    call(first, "implement", { model: "opus", usage, durationMs: 10 * MIN });
    verdict(first, true);
    openPr(1, first, 120);
    const silent = run("T-2", { decision: split("sonnet", { weights: { opus: 1, sonnet: 9 } }) });
    call(silent, "implement", { model: "sonnet" });
    openPr(2, silent);
    for (const pr of [1, 2]) state.markAgentPrClosed(REPO, pr, "merged");

    const rows = cells();
    expect(rows).toContainEqual([
      "claude-code",
      "opus",
      "1",
      "0",
      "0",
      "1",
      "0 of 1",
      "100% (1 of 1)",
      "1.0 (1 task)",
      "10m00s (1 task)",
    ]);
    expect(rows.map((row) => row.slice(0, 4))).toContainEqual([
      "claude-code",
      "opus",
      "up to 150",
      "1",
    ]);
    expect(rows).toContainEqual([
      "opus",
      "claude-code",
      "1",
      "1",
      "1,000",
      "5,000",
      "unknown",
      "10",
    ]);
    expect(rows).toContainEqual([
      "sonnet",
      "claude-code",
      "1",
      "0",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(text()).toContain("Model split trial: 2 tasks assigned");
    expect(text()).toContain("fewer than 30 finished tasks");
    expect(text()).toContain(
      "weights changed between these tasks: opus 50, sonnet 50; then opus 1",
    );
  });

  test("prints nothing without splits", () => {
    expect(renderSplitComparisons(comparisons())).toEqual([]);
  });
});
