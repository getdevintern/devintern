/**
 * PR outcomes by implementation model: how PRs are tied to the agent call that
 * implemented them, the counts, the stats body, the text, and PR size recording.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseAutoMergeResultLine } from "../src/lib/acquirers/auto-merge-cli";
import { DashboardData, handleStats } from "../src/lib/observability/dashboard-api";
import type { PrOutcomes } from "../src/lib/observability/dashboard-pr-outcomes";
import { applyAgentPrFetch, resolveAgentPrMerge } from "../src/lib/review/agent-pr-reconciler";
import type { AgentUsageStep, RunAgentUsage } from "../src/lib/state/run-agent-usage";
import { RunStore } from "../src/lib/state/run-store";
import type { RunMeta, RunStatus } from "../src/lib/state/run-types";
import { WorkerState } from "../src/lib/state/worker-state";
import { countChangedLines } from "../src/lib/utils/git-diff-size";
import { renderPrOutcomes } from "../src/lib/worker/dashboard-read-pr-outcomes";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const REPO = "acme/web";

let dir: string;
let dbPath: string;
let runs: RunStore;
let state: WorkerState;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pr-outcomes-"));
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

function run(
  meta: Partial<RunMeta> = {},
  { at = NOW - 2 * HOUR, status = "succeeded" as RunStatus } = {},
): number {
  const id = runs.createRun({ origin: "task", harness: "claude-code", repo: REPO, ...meta });
  db.run("UPDATE runs SET started_at = ?, finished_at = ?, status = ? WHERE id = ?", [
    at,
    at + HOUR,
    status,
    id,
  ]);
  return id;
}

function call(
  runId: number,
  step: AgentUsageStep,
  options: Partial<Pick<RunAgentUsage, "harness" | "model" | "usage">> = {},
): void {
  const { harness = "claude-code", model, usage } = options;
  const id = runs.agentUsage.start({ runId, step, harness, model }, NOW - HOUR);
  if (id === undefined) throw new Error("usage row not written");
  runs.agentUsage.finish(id, { durationMs: 1_000, usage });
}

function verdict(runId: number, approved: boolean): void {
  runs.addStage(runId, "verify", "succeeded", "", JSON.stringify({ approved }));
}

function openPr(
  prNumber: number,
  options: { at?: number; lines?: number; taskKey?: string; branch?: string } = {},
): void {
  const { at = NOW - HOUR, lines, taskKey, branch } = options;
  state.recordAgentChangeRequest(
    {
      provider: "github",
      instanceUrl: "https://github.com",
      projectPath: REPO,
      number: prNumber,
      webUrl: `https://github.com/${REPO}/pull/${prNumber}`,
    },
    { taskKey, branch, changedLines: lines },
  );
  db.run("UPDATE agent_prs SET created_at = ? WHERE pr_number = ?", [at, prNumber]);
}

/** A PR implemented by one run with one implement call. */
function implemented(
  prNumber: number,
  model: string | undefined,
  options: Parameters<typeof openPr>[1] = {},
): number {
  const id = run({ taskKey: `T-${prNumber}`, prNumber });
  call(id, "implement", { model });
  openPr(prNumber, options);
  return id;
}

function outcomes(window = "7d"): PrOutcomes | undefined {
  const data = new DashboardData({ dbPath, workspaceDir: dir, workingDir: dir, logDirs: [] });
  const { body } = handleStats(data, new URLSearchParams({ window }));
  // As it travels over HTTP.
  const wire = JSON.parse(JSON.stringify(body)) as { stats: { prOutcomes?: PrOutcomes } };
  return wire.stats.prOutcomes;
}

function models(result = outcomes()): [string, string | undefined, number][] {
  return (result?.groups ?? []).map(({ harness, model, prs }) => [harness, model, prs]);
}

function changedLines(prNumber: number): unknown {
  return (
    db.query("SELECT changed_lines AS n FROM agent_prs WHERE pr_number = ?").get(prNumber) as {
      n: unknown;
    }
  ).n;
}

describe("stats body", () => {
  test("has every count of a group, with the PRs behind each rate", () => {
    const first = implemented(1, "opus", { lines: 120 });
    call(first, "verify", { model: "sonnet" });
    verdict(first, false);
    verdict(first, true);
    // Neither of these is a round with a verdict.
    runs.addStage(first, "verify", "skipped", "", JSON.stringify({ interrupted: true }));
    runs.addStage(first, "verify", "failed", "", "{not json");
    state.markAgentPrClosed(REPO, 1, "merged", { mergedAt: NOW });
    run({ origin: "ci_fix", prNumber: 1 }, { at: NOW });
    run({ origin: "ci_fix", prNumber: 1 }, { at: NOW, status: "failed" });
    implemented(2, "opus", { lines: 500 });
    state.markAgentPrClosed(REPO, 2, "closed");
    run({ origin: "pr_mention", prNumber: 2 }, { at: NOW });
    // Settled before an agent worked on it.
    run({ origin: "ci_fix", prNumber: 2 }, { at: NOW, status: "abandoned" });
    implemented(3, "opus");
    implemented(4, "opus", { lines: 130 });
    // Closed by a path that could not tell why.
    state.markAgentPrClosed(REPO, 4);

    const result = outcomes();
    const week = expect.objectContaining({ weekStart: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) });
    const none = { prs: 0, rounds: 0 };
    const untimed = { prs: 0, medianMs: null };
    expect(result).toEqual({
      prs: 4,
      groups: [
        {
          harness: "claude-code",
          model: "opus",
          prs: 4,
          merged: 1,
          closed: 1,
          open: 1,
          unknownOutcome: 1,
          ciFixPrs: 1,
          feedbackPrs: 1,
          verify: { prs: 1, rounds: 2 },
          timeToMerge: { prs: 1, medianMs: 2 * HOUR },
          bySize: [
            {
              size: "up-to-150",
              prs: 2,
              merged: 1,
              closed: 0,
              open: 0,
              unknownOutcome: 1,
              ciFixPrs: 1,
              feedbackPrs: 0,
              verify: { prs: 1, rounds: 2 },
              timeToMerge: { prs: 1, medianMs: 2 * HOUR },
            },
            {
              size: "401-900",
              prs: 1,
              merged: 0,
              closed: 1,
              open: 0,
              unknownOutcome: 0,
              ciFixPrs: 0,
              feedbackPrs: 1,
              verify: none,
              timeToMerge: untimed,
            },
            {
              size: "unknown",
              prs: 1,
              merged: 0,
              closed: 0,
              open: 1,
              unknownOutcome: 0,
              ciFixPrs: 0,
              feedbackPrs: 0,
              verify: none,
              timeToMerge: untimed,
            },
          ],
          perWeek: expect.arrayContaining([week]),
        },
      ],
      tokensPerMergedPr: [{ harness: "claude-code", mergedPrs: 1, prsWithTokens: 0 }],
    });
  });

  test("splits sizes at 150, 400, and 900 changed lines", () => {
    [0, 150, 151, 400, 401, 900, 901].forEach((lines, index) =>
      implemented(index + 1, "opus", { lines }),
    );
    implemented(8, "opus");
    expect(outcomes()?.groups[0].bySize.map(({ size, prs }) => [size, prs])).toEqual([
      ["up-to-150", 2],
      ["151-400", 2],
      ["401-900", 2],
      ["over-900", 1],
      ["unknown", 1],
    ]);
  });

  test("covers PRs opened in the window, by week", () => {
    implemented(1, "opus", { at: NOW - 20 * DAY });
    implemented(2, "opus");
    expect(outcomes("7d")?.prs).toBe(1);
    expect(outcomes("30d")?.prs).toBe(2);
    expect(outcomes("30d")?.groups[0].perWeek.map(({ count }) => count)).toEqual([1, 1]);
  });

  test("an empty window has no groups", () => {
    expect(outcomes()).toEqual({ prs: 0, groups: [], tokensPerMergedPr: [] });
    implemented(1, "opus", { at: NOW - 20 * DAY });
    expect(outcomes()).toEqual({ prs: 0, groups: [], tokensPerMergedPr: [] });
  });

  test("databases from before the table or the size column still answer", () => {
    implemented(1, "opus", { lines: 10 });
    db.run("ALTER TABLE agent_prs DROP COLUMN changed_lines");
    expect(outcomes()?.groups[0].bySize.map(({ size }) => size)).toEqual(["unknown"]);
    db.run("DROP TABLE run_agent_usage");
    expect(models()).toEqual([["claude-code", undefined, 1]]);
  });
});

describe("implementation model", () => {
  test("groups by harness and model, most PRs first, unknown models apart", () => {
    implemented(1, "opus");
    implemented(2, "sonnet");
    implemented(3, "sonnet");
    implemented(4, undefined);
    const codex = run({ harness: "codex", prNumber: 5 });
    call(codex, "implement", { harness: "codex", model: "sonnet" });
    openPr(5);
    expect(models()).toEqual([
      ["claude-code", "sonnet", 2],
      ["claude-code", "opus", 1],
      ["claude-code", undefined, 1],
      ["codex", "sonnet", 1],
    ]);
  });

  test("is the last implement call, not another step's or a follow-up's model", () => {
    const id = run({ prNumber: 1 });
    call(id, "implement", { model: "haiku" });
    call(id, "implement", { model: "opus" });
    call(id, "verify", { model: "sonnet" });
    call(id, "verify-fix", { model: "sonnet" });
    openPr(1);
    call(run({ origin: "pr_mention", prNumber: 1 }, { at: NOW }), "implement", { model: "fable" });
    expect(models()).toEqual([["claude-code", "opus", 1]]);
  });

  test("a run recorded without calls is unknown, even when other calls name a model", () => {
    const id = run({ harness: "codex", prNumber: 1 });
    call(id, "verify", { model: "sonnet" });
    openPr(1);
    expect(models()).toEqual([["codex", undefined, 1]]);
  });

  test("a resumed delivery counts for the deferred run that implemented", () => {
    const deferred = run({ taskKey: "T-1" }, { at: NOW - 5 * HOUR, status: "deferred" });
    call(deferred, "implement", { model: "opus" });
    verdict(deferred, false);
    const resumed = run({ taskKey: "T-1", harness: "codex", prNumber: 1 });
    verdict(resumed, true);
    openPr(1);
    state.markAgentPrClosed(REPO, 1, "merged", { mergedAt: NOW });
    expect(outcomes()?.groups).toMatchObject([
      {
        harness: "claude-code",
        model: "opus",
        verify: { prs: 1, rounds: 2 },
        timeToMerge: { medianMs: 5 * HOUR },
      },
    ]);
  });

  test("an earlier failed attempt or another repository's run is not the implementation", () => {
    call(run({ taskKey: "T-1" }, { at: NOW - 5 * HOUR, status: "failed" }), "implement", {
      model: "opus",
    });
    call(
      run({ taskKey: "T-1", repo: "acme/api" }, { at: NOW - 4 * HOUR, status: "deferred" }),
      "implement",
      { model: "haiku" },
    );
    run({ taskKey: "T-1", prNumber: 1 });
    openPr(1);
    expect(models()).toEqual([["claude-code", undefined, 1]]);
  });

  test("a PR adopted from a failed run is found by task and branch", () => {
    const id = run({ taskKey: "T-1", branch: "feature/t-1" }, { status: "failed" });
    call(id, "implement", { model: "opus" });
    openPr(1, { taskKey: "T-1", branch: "feature/t-1" });
    openPr(2, { taskKey: "T-1", branch: "feature/other" });
    expect(models()).toEqual([
      ["claude-code", "opus", 1],
      ["unknown", undefined, 1],
    ]);
  });
});

describe("tokens per merged PR", () => {
  test("averages complete PRs within one harness, over all runs on the PR", () => {
    const usage = {
      inputTokens: 100,
      outputTokens: 10,
      cachedInputTokens: 1_000,
      cacheWriteTokens: 200,
    };
    const first = implemented(1, "opus");
    call(first, "verify", { model: "sonnet", usage });
    db.run("UPDATE run_agent_usage SET input_tokens = 300, output_tokens = 30 WHERE run_id = ?", [
      first,
    ]);
    db.run(
      "UPDATE run_agent_usage SET cached_input_tokens = 0, cache_write_tokens = 200 WHERE step = 'implement'",
    );
    call(run({ origin: "ci_fix", prNumber: 1 }, { at: NOW }), "ci-fix", { usage });
    call(run({ origin: "pr_mention", prNumber: 1 }, { at: NOW }), "review-feedback", {
      harness: "codex",
      usage: { inputTokens: 7, outputTokens: 1, cacheWriteTokens: 2 },
    });
    // One call without an output count makes the PR's total unknown.
    const second = run({ prNumber: 2 });
    call(second, "implement", { usage });
    call(second, "verify", { usage: { inputTokens: 5 } });
    openPr(2);
    // Not merged.
    call(implemented(3, "opus"), "verify", { usage });
    for (const pr of [1, 2]) state.markAgentPrClosed(REPO, pr, "merged");

    expect(outcomes()?.tokensPerMergedPr).toEqual([
      {
        harness: "claude-code",
        mergedPrs: 2,
        prsWithTokens: 1,
        average: {
          inputTokens: 700,
          outputTokens: 70,
          cachedInputTokens: 2_000,
          cacheWriteTokens: 600,
        },
      },
      {
        harness: "codex",
        mergedPrs: 1,
        prsWithTokens: 1,
        average: { inputTokens: 7, outputTokens: 1, cacheWriteTokens: 2 },
      },
    ]);
    const cells = renderPrOutcomes(outcomes())
      .join("\n")
      .split("\n")
      .map((line) => line.split(/ {2,}/));
    expect(cells).toContainEqual(["claude-code", "2", "1", "700", "2,000", "600", "70"]);
    expect(cells).toContainEqual(["codex", "1", "1", "7", "unknown", "2", "1"]);

    // One call recorded before cache writes were: the PR's count is unknown.
    db.run("UPDATE run_agent_usage SET cache_write_tokens = NULL WHERE step = 'ci-fix'");
    expect(outcomes()?.tokensPerMergedPr[0]?.average).toEqual({
      inputTokens: 700,
      outputTokens: 70,
      cachedInputTokens: 2_000,
    });
  });

  const small = { inputTokens: 100, outputTokens: 10 };
  const large = { inputTokens: 9_000, outputTokens: 900 };

  test("includes the runs a usage limit deferred during the implementation", () => {
    const failed = run({ taskKey: "T-1" }, { at: NOW - 6 * HOUR, status: "failed" });
    call(failed, "implement", { model: "haiku", usage: large });
    // Deferred before it implemented anything.
    const early = run({ taskKey: "T-1" }, { at: NOW - 5 * HOUR, status: "deferred" });
    call(early, "feasibility", { model: "haiku", usage: small });
    const deferred = run({ taskKey: "T-1" }, { at: NOW - 4 * HOUR, status: "deferred" });
    call(deferred, "implement", { model: "sonnet", usage: large });
    call(run({ taskKey: "T-1", prNumber: 1 }), "implement", { model: "opus", usage: small });
    openPr(1);
    state.markAgentPrClosed(REPO, 1, "merged", { mergedAt: NOW });

    const result = outcomes();
    expect(result?.tokensPerMergedPr).toEqual([
      {
        harness: "claude-code",
        mergedPrs: 1,
        prsWithTokens: 1,
        average: { inputTokens: 9_200, outputTokens: 920 },
      },
    ]);
    // The run that finished the implementation still names the model and the start.
    expect(result?.groups).toMatchObject([{ model: "opus", timeToMerge: { medianMs: 2 * HOUR } }]);
  });

  test("includes later task runs on the open PR, with their deferrals and verify rounds", () => {
    const local = { origin: "local", taskKey: "local-x" } as const;
    const first = run({ ...local, prNumber: 1 }, { at: NOW - 5 * HOUR });
    call(first, "implement", { model: "opus", usage: small });
    verdict(first, true);
    openPr(1, { at: NOW - 4 * HOUR });
    const deferred = run(local, { at: NOW - 3 * HOUR, status: "deferred" });
    call(deferred, "implement", { model: "sonnet", usage: small });
    const second = run({ ...local, prNumber: 1 });
    call(second, "implement", { model: "sonnet", usage: large });
    verdict(second, false);
    verdict(second, true);
    state.markAgentPrClosed(REPO, 1, "merged");

    const result = outcomes();
    expect(result?.tokensPerMergedPr).toMatchObject([
      { mergedPrs: 1, prsWithTokens: 1, average: { inputTokens: 9_200, outputTokens: 920 } },
    ]);
    expect(result?.groups).toMatchObject([{ model: "opus", verify: { prs: 1, rounds: 3 } }]);
  });

  test("counts a deferred run once, and only for the PR it names", () => {
    const task = { taskKey: "T-1" };
    // Opened PR 1 before the limit; both runs lead to it.
    const deferred = run({ ...task, prNumber: 1 }, { at: NOW - 5 * HOUR, status: "deferred" });
    call(deferred, "implement", { model: "opus", usage: large });
    const resumed = run({ ...task, prNumber: 1 }, { at: NOW - 4 * HOUR, status: "deferred" });
    call(resumed, "verify", { usage: small });
    // PR 1 was closed meanwhile, so the next run opened another.
    call(run({ ...task, prNumber: 2 }), "implement", { model: "opus", usage: small });
    openPr(1);
    openPr(2);
    state.markAgentPrClosed(REPO, 2, "merged");
    expect(outcomes()?.tokensPerMergedPr).toMatchObject([{ mergedPrs: 1, average: small }]);
    state.markAgentPrClosed(REPO, 1, "merged");
    db.run("UPDATE agent_prs SET close_reason = 'closed', merged_at = NULL WHERE pr_number = 2");
    db.run("UPDATE agent_prs SET close_reason = 'merged' WHERE pr_number = 1");
    expect(outcomes()?.tokensPerMergedPr).toMatchObject([
      { mergedPrs: 1, average: { inputTokens: 9_100, outputTokens: 910 } },
    ]);
  });
});

describe("PR size", () => {
  test("is stored when the PR is opened and replaced by the size at the merge", () => {
    openPr(1, { lines: 20 });
    // Registering the PR again without a size keeps it.
    openPr(1);
    expect(changedLines(1)).toBe(20);
    const merged = { state: "closed", merged: true, merged_at: new Date(NOW).toISOString() };
    applyAgentPrFetch(
      state,
      { repo: REPO, prNumber: 1 },
      { data: { ...merged, additions: 200, deletions: 5 }, notModified: false },
    );
    expect(changedLines(1)).toBe(205);
    // A payload without counts keeps the size from the opening.
    openPr(2, { lines: 30 });
    applyAgentPrFetch(
      state,
      { repo: REPO, prNumber: 2 },
      { data: { ...merged, additions: "many" }, notModified: false },
    );
    expect(changedLines(2)).toBe(30);
  });

  test("the CI watcher's payload carries it for merges only", () => {
    const payload = { merged: true, changedLines: 12 };
    expect(resolveAgentPrMerge("closed", payload)).toEqual({
      reason: "merged",
      merge: { changedLines: 12 },
    });
    expect(resolveAgentPrMerge("closed", { merged: false, changedLines: 12 })).toEqual({
      reason: "closed",
    });
  });

  test("an auto-merge reports it to the worker", () => {
    const line = JSON.stringify({ outcome: "merged", message: "ok", changedLines: 42 });
    expect(parseAutoMergeResultLine(line)?.changedLines).toBe(42);
  });

  test("a registry from before the column gains it", () => {
    openPr(1);
    db.run("ALTER TABLE agent_prs DROP COLUMN changed_lines");
    new WorkerState(dbPath).close();
    expect(changedLines(1)).toBeNull();
  });

  test("is counted from the branch point, without binary files", () => {
    const repo = join(dir, "repo");
    const git = (...args: string[]) => {
      const { exitCode, stderr } = Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: repo },
      );
      if (exitCode !== 0) throw new Error(stderr.toString());
    };
    Bun.spawnSync(["git", "init", "-q", repo]);
    writeFileSync(join(repo, "a.txt"), "1\n2\n3\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(repo, "a.txt"), "1\nchanged\n3\n4\n");
    writeFileSync(join(repo, "b.bin"), Buffer.from([0, 1, 2, 0]));
    git("add", ".");
    git("commit", "-qm", "work");
    expect(countChangedLines("main", repo)).toBe(3);
    expect(countChangedLines("origin/main", repo)).toBe(3);
    expect(countChangedLines("missing", repo)).toBeUndefined();
  });
});

describe("text output", () => {
  test("shows the PRs beside every rate, sizes, weeks, and tokens", () => {
    const id = implemented(1, "opus", { lines: 120 });
    verdict(id, true);
    state.markAgentPrClosed(REPO, 1, "merged", { mergedAt: NOW });
    run({ origin: "ci_fix", prNumber: 1 }, { at: NOW });
    implemented(2, undefined);

    const lines = renderPrOutcomes(outcomes());
    const text = lines.join("\n");
    const rows = text.split("\n").map((line) => line.split(/ {2,}/));
    expect(text).toContain("PR outcomes by implementation model: 2 PRs opened");
    expect(rows).toContainEqual([
      "claude-code",
      "opus",
      "up to 150",
      "1",
      "1",
      "0",
      "0",
      "100% (1 of 1)",
      "0% (0 of 1)",
      "1.0 (1 PR)",
      "2h00m (1 PR)",
    ]);
    expect(rows.map((row) => row.slice(0, 3))).toContainEqual(["claude-code", "unknown", "all"]);
    expect(rows).toContainEqual(["WEEK OF", "HARNESS", "MODEL", "PRS"]);
    expect(rows).toContainEqual([
      "claude-code",
      "1",
      "0",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
    // Only shown when a PR's outcome is unknown.
    expect(text).not.toContain("UNKNOWN");
  });

  test("says when no PR was opened, and nothing when it is unavailable", () => {
    expect(renderPrOutcomes(outcomes()).join("\n")).toContain("no PRs opened");
    expect(renderPrOutcomes(undefined)).toEqual([]);
  });
});
