/**
 * Agent time and tokens by step, harness, and model: the run store query, the
 * dashboard bodies that carry it, and the text of the read commands.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  DashboardData,
  handleRunDetail,
  handleStats,
} from "../src/lib/observability/dashboard-api";
import type { AgentUsageStep, RunAgentUsage } from "../src/lib/state/run-agent-usage";
import type { AgentUsageBreakdown } from "../src/lib/state/run-agent-usage-breakdown";
import { RunStore } from "../src/lib/state/run-store";
import { renderAgentUsage } from "../src/lib/worker/dashboard-read-usage";

const T0 = Date.now() - 3_600_000;
const EMPTY: AgentUsageBreakdown = { calls: 0, callsWithTokens: 0, groups: [] };

let dir: string;
let dbPath: string;
let store: RunStore;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-breakdown-"));
  dbPath = join(dir, "queue.db");
  store = new RunStore(dbPath);
  db = new Database(dbPath);
});

afterEach(() => {
  db.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function newRun(startedAt = T0): number {
  const id = store.createRun({ origin: "task", harness: "claude-code" });
  db.run("UPDATE runs SET started_at = ? WHERE id = ?", [startedAt, id]);
  return id;
}

function call(
  runId: number,
  step: AgentUsageStep,
  options: Partial<Pick<RunAgentUsage, "harness" | "model" | "durationMs" | "usage">> & {
    at?: number;
  } = {},
): void {
  const { harness = "claude-code", model, durationMs = 1_000, usage, at = T0 } = options;
  const id = store.agentUsage.start({ runId, step, harness, model }, at);
  if (id === undefined) throw new Error("usage row not written");
  store.agentUsage.finish(id, { durationMs, usage });
}

/** A verify stage row covering `[from, to]`. */
function verifyStage(runId: number, from: number, to: number, detail: unknown): void {
  db.run(
    `INSERT INTO run_stages (run_id, stage, status, detail, created_at, started_at)
     VALUES (?, 'verify', 'succeeded', ?, ?, ?)`,
    [runId, typeof detail === "string" ? detail : JSON.stringify(detail), to, from],
  );
}

function verifyPassesOf(scope: { runId: number } | { since: number } = { since: 0 }) {
  return store
    .agentUsageBreakdown(scope)
    .groups.filter((group) => group.step === "verify")
    .map((group) => [group.model, group.verifyPasses]);
}

/** Body as it travels over HTTP. */
function wire(body: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(body));
}

function dashboard(path = dbPath): DashboardData {
  return new DashboardData({ dbPath: path, workspaceDir: dir, workingDir: dir, logDirs: [] });
}

function statsUsage(window: string, path = dbPath): unknown {
  const { body } = handleStats(dashboard(path), new URLSearchParams({ window }));
  return (wire(body).stats as { agentUsage?: unknown }).agentUsage;
}

describe("breakdown", () => {
  test("groups by step, harness, and model, and sums only reported tokens", () => {
    const first = newRun();
    const second = newRun();
    call(first, "implement", {
      model: "opus",
      durationMs: 60_000,
      usage: { inputTokens: 10, outputTokens: 20, cachedInputTokens: 300, cacheWriteTokens: 40 },
    });
    call(second, "implement", {
      model: "opus",
      durationMs: 30_000,
      usage: { inputTokens: 1, outputTokens: 2, cachedInputTokens: 0 },
    });
    call(second, "implement", { model: "opus", durationMs: 5_000 });
    call(second, "implement", { harness: "codex", model: "opus", usage: { outputTokens: 7 } });
    call(second, "implement", { harness: "opencode", durationMs: 2_000 });

    expect(store.agentUsageBreakdown({ since: 0 })).toEqual({
      calls: 5,
      callsWithTokens: 3,
      groups: [
        {
          step: "implement",
          harness: "claude-code",
          model: "opus",
          calls: 3,
          callsWithTokens: 2,
          durationMs: 95_000,
          usage: {
            inputTokens: 11,
            outputTokens: 22,
            cachedInputTokens: 300,
            cacheWriteTokens: 40,
          },
        },
        { step: "implement", harness: "opencode", calls: 1, callsWithTokens: 0, durationMs: 2_000 },
        {
          step: "implement",
          harness: "codex",
          model: "opus",
          calls: 1,
          callsWithTokens: 1,
          durationMs: 1_000,
          usage: { outputTokens: 7 },
        },
      ],
    });
    expect(store.agentUsageBreakdown({ runId: first })).toMatchObject({ calls: 1 });
  });

  test("leaves out a call that is still working", () => {
    const run = newRun();
    store.agentUsage.start({ runId: run, step: "implement", harness: "codex" }, T0);
    expect(store.agentUsageBreakdown({ runId: run })).toEqual(EMPTY);
    // Its recording process was killed: the call counts until the run finished.
    db.run("UPDATE runs SET finished_at = ? WHERE id = ?", [T0 + 9_000, run]);
    expect(store.agentUsageBreakdown({ runId: run }).groups).toEqual([
      { step: "implement", harness: "codex", calls: 1, callsWithTokens: 0, durationMs: 9_000 },
    ]);
  });
});

describe("verify passes", () => {
  test("count toward the model that gave the verdict", () => {
    const run = newRun();
    call(run, "verify", { model: "sonnet", at: T0 + 10 });
    verifyStage(run, T0, T0 + 1_100, { approved: false });
    // The second pass needed a follow-up call for its verdict.
    call(run, "verify", { model: "sonnet", at: T0 + 2_000 });
    call(run, "verify", { model: "sonnet", at: T0 + 3_100 });
    verifyStage(run, T0 + 2_000, T0 + 4_200, { approved: true });
    call(run, "verify", { model: "opus", at: T0 + 5_000 });
    verifyStage(run, T0 + 5_000, T0 + 6_000, { approved: true });

    expect(Object.fromEntries(verifyPassesOf())).toEqual({
      sonnet: { total: 2, approved: 1 },
      opus: { total: 1, approved: 1 },
    });
    expect(verifyPassesOf({ runId: run })).toHaveLength(2);
  });

  test.each([
    ["no verdict", { error: "bad JSON", attempts: 2 }],
    ["an unreadable detail", '{"approved":tr'],
  ])("a pass with %s is left out", (_name, detail) => {
    const run = newRun();
    call(run, "verify", { model: "sonnet" });
    verifyStage(run, T0, T0 + 1_000, detail);
    expect(verifyPassesOf()).toEqual([["sonnet", undefined]]);
  });

  test("a pass that cannot be tied to one model is left out", () => {
    const mixed = newRun();
    call(mixed, "verify", { model: "sonnet", at: T0 });
    call(mixed, "verify", { model: "opus", at: T0 + 1_000 });
    verifyStage(mixed, T0, T0 + 2_000, { approved: true });
    // Two passes that both cover the only call.
    const shared = newRun();
    call(shared, "verify", { model: "haiku", at: T0 + 500 });
    verifyStage(shared, T0, T0 + 1_000, { approved: true });
    verifyStage(shared, T0 + 500, T0 + 2_000, { approved: false });
    // A pass outside the call's time, and one without any call.
    const apart = newRun();
    call(apart, "verify", { model: "fable", at: T0 });
    verifyStage(apart, T0 + 5_000, T0 + 6_000, { approved: true });
    verifyStage(newRun(), T0, T0 + 1_000, { approved: true });

    expect(verifyPassesOf().map(([, passes]) => passes)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("dashboard bodies", () => {
  test("stats and run detail carry the breakdown, windowed by run start", () => {
    const old = newRun(Date.now() - 20 * 86_400_000);
    const recent = newRun();
    call(old, "implement", { model: "opus" });
    call(recent, "verify", { model: "sonnet", usage: { inputTokens: 5, cacheWriteTokens: 0 } });
    verifyStage(recent, T0, T0 + 1_000, { approved: true });

    const expected = {
      calls: 1,
      callsWithTokens: 1,
      groups: [
        {
          step: "verify",
          harness: "claude-code",
          model: "sonnet",
          calls: 1,
          callsWithTokens: 1,
          durationMs: 1_000,
          usage: { inputTokens: 5, cacheWriteTokens: 0 },
          verifyPasses: { total: 1, approved: 1 },
        },
      ],
    };
    expect(statsUsage("7d")).toEqual(expected);
    expect(statsUsage("30d")).toMatchObject({ calls: 2, callsWithTokens: 1 });
    expect(wire(handleRunDetail(dashboard(), String(recent)).body).agentUsage).toEqual(expected);
  });

  test("an empty window and a run without rows have no calls", () => {
    expect(statsUsage("7d")).toEqual(EMPTY);
    const run = newRun();
    expect(statsUsage("7d")).toEqual(EMPTY);
    expect(wire(handleRunDetail(dashboard(), String(run)).body).agentUsage).toEqual(EMPTY);
  });

  test("a database from before the table still serves stats and runs", () => {
    const run = newRun();
    db.run("DROP TABLE run_agent_usage");
    expect(statsUsage("all")).toEqual(EMPTY);
    expect(wire(handleRunDetail(dashboard(), String(run)).body).agentUsage).toEqual(EMPTY);
  });

  test("an unreadable row costs only the breakdown", () => {
    const run = newRun();
    call(run, "implement");
    db.run("UPDATE run_agent_usage SET step = 'from-the-future'");
    expect(statsUsage("all")).toBeUndefined();
    const { status, body } = handleRunDetail(dashboard(), String(run));
    expect(status).toBe(200);
    expect(wire(body)).not.toHaveProperty("agentUsage");
  });
});

describe("text output", () => {
  test("shows coverage, unknown values, and the approved share", () => {
    const text = renderAgentUsage({
      calls: 507,
      callsWithTokens: 410,
      groups: [
        {
          step: "verify",
          harness: "claude-code",
          model: "sonnet",
          calls: 410,
          callsWithTokens: 410,
          durationMs: 7_260_000,
          usage: { inputTokens: 1_200, outputTokens: 3_400, cacheWriteTokens: 21_000 },
          verifyPasses: { total: 4, approved: 3 },
        },
        { step: "verify", harness: "pi", calls: 7, callsWithTokens: 0, durationMs: 1_000 },
        { step: "implement", harness: "pi", calls: 90, callsWithTokens: 0, durationMs: 1_000 },
      ],
    }).join("\n");
    expect(text).toContain("Agent usage: tokens reported for 410 of 507 calls");
    const rows = text.split("\n").map((line) => line.split(/ {2,}/));
    expect(rows.slice(2)).toEqual([
      [
        "STEP",
        "HARNESS",
        "MODEL",
        "CALLS",
        "WITH TOKENS",
        "TIME",
        "INPUT",
        "CACHED INPUT",
        "CACHE WRITE",
        "OUTPUT",
        "PASSES APPROVED",
      ],
      [
        "verify",
        "claude-code",
        "sonnet",
        "410",
        "410",
        "2h01m",
        "1,200",
        "unknown",
        "21,000",
        "3,400",
        "75% (3 of 4)",
      ],
      [
        "verify",
        "pi",
        "unknown",
        "7",
        "0",
        "1s",
        "unknown",
        "unknown",
        "unknown",
        "unknown",
        "unknown",
      ],
      ["implement", "pi", "unknown", "90", "0", "1s", "unknown", "unknown", "unknown", "unknown"],
    ]);
  });

  test("says when nothing was recorded, and nothing when it is unavailable", () => {
    expect(renderAgentUsage(EMPTY).join("\n")).toContain("no finished agent calls recorded");
    expect(renderAgentUsage(undefined)).toEqual([]);
  });
});
