/**
 * Usage rows of real agent processes: fake CLIs print what Claude Code and
 * Codex print, and the rows are read back from the run store.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getHarness } from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";
import { runAgentProcess } from "../src/lib/agent/agent-process";
import { pullRequestStep } from "../src/lib/agent/agent-usage";
import type { AgentCall } from "../src/lib/agent/agent-usage";
import { RunArtifactRegistry } from "../src/lib/artifacts/registry";
import { DeliveryBriefing } from "../src/lib/agent/delivery-summary";
import { verifyImplementation } from "../src/lib/agent/verify";
import type { DeliveryState } from "../src/lib/agent/run-harness-finalize";
import { HARNESS_LOG_RUN_ID_ENV } from "../src/lib/observability/harness-logs";
import { parseReviewFeedback, runAgentPrompt } from "../src/lib/review/auto-review-loop";
import {
  beginRun,
  endRun,
  getActiveRunContext,
  resetRunRecorder,
} from "../src/lib/state/run-recorder";
import type { RunAgentUsage } from "../src/lib/state/run-agent-usage";
import { RunStore } from "../src/lib/state/run-store";

const SESSION = "00000000-0000-4000-8000-000000000000";
const ENV_KEYS = [
  "WEBHOOK_QUEUE_DB",
  "AGENT_SANDBOX",
  "AGENT_MODEL",
  "AGENT_EFFORT",
  "CLAUDE_CODE_MODEL",
  HARNESS_LOG_RUN_ID_ENV,
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let dir: string;
let dbPath: string;

beforeEach(() => {
  resetRunRecorder();
  dir = mkdtempSync(join(tmpdir(), "agent-usage-"));
  dbPath = join(dir, "queue.db");
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.WEBHOOK_QUEUE_DB = dbPath;
  process.env.AGENT_SANDBOX = "none";
});

afterEach(() => {
  resetRunRecorder();
  rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function harness(name: string): AgentHarness {
  const found = getHarness(name);
  if (!found) throw new Error(`no harness ${name}`);
  return found;
}

/** Write a fake CLI that prints the given output. */
function cli(output: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  then?: string;
}): string {
  const id = Math.random().toString(36).slice(2);
  writeFileSync(join(dir, `${id}.out`), output.stdout ?? "");
  writeFileSync(join(dir, `${id}.err`), output.stderr ?? "");
  const path = join(dir, id);
  writeFileSync(
    path,
    `#!/bin/sh\ncat "${path}.err" >&2\ncat "${path}.out"\n${output.then ?? ""}\nexit ${output.exitCode ?? 0}\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

const jsonl = (...events: object[]): string =>
  events.map((event) => `${JSON.stringify({ session_id: SESSION, ...event })}\n`).join("");
const INIT = { type: "system", subtype: "init", model: "claude-sonnet-5-6" };
const REPLY = {
  type: "assistant",
  message: {
    id: "msg_1",
    model: "claude-sonnet-5-6",
    content: [{ type: "text", text: "working" }],
    usage: {
      input_tokens: 7,
      output_tokens: 1,
      cache_read_input_tokens: 70,
      cache_creation_input_tokens: 700,
    },
  },
};
const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "done",
  usage: {
    input_tokens: 1200,
    output_tokens: 3400,
    cache_read_input_tokens: 88000,
    cache_creation_input_tokens: 21000,
    output_tokens_details: { thinking_tokens: 900 },
  },
};
const RESULT_USAGE = {
  inputTokens: 1200,
  outputTokens: 3400,
  cachedInputTokens: 88000,
  cacheWriteTokens: 21000,
  reasoningTokens: 900,
};

function run(name: string, path: string, call: AgentCall, extra: { timeoutMinutes?: number } = {}) {
  return runAgentProcess(
    {
      resolvedPath: path,
      args: ["-p", "x"],
      spawnOptions: {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CODEX_HOME: dir },
      },
    },
    { harness: harness(name), call, timeoutMinutes: 1, ...extra },
  );
}

function rows(runId: number) {
  const store = new RunStore(dbPath, { readonly: true });
  try {
    return store.agentUsage.list(runId);
  } finally {
    store.close();
  }
}

function begin(origin: "task" | "ci_fix" = "task"): number {
  beginRun({ origin, taskKey: "T-1" });
  return getActiveRunContext()!.id;
}

describe("agent usage rows", () => {
  test("Claude Code: configured model and reported tokens; the output stays plain text", async () => {
    const runId = begin();
    const exit = await run("claude-code", cli({ stdout: jsonl(INIT, REPLY, RESULT) }), {
      step: "implement",
      model: "sonnet",
      effort: "high",
    });
    expect(exit).toMatchObject({ kind: "exited", code: 0, stdout: "done\n", stderr: "" });
    expect(rows(runId)).toEqual([
      {
        runId,
        step: "implement",
        harness: "claude-code",
        model: "sonnet",
        effort: "high",
        durationMs: expect.any(Number),
        usage: RESULT_USAGE,
      },
    ]);
  });

  test.each([undefined, "default"])(
    "model %p falls back to the one the harness reports",
    async (model) => {
      const runId = begin();
      await run("claude-code", cli({ stdout: jsonl(INIT, RESULT) }), { step: "verify", model });
      expect(rows(runId)[0]?.model).toBe("claude-sonnet-5-6");
    },
  );

  test("Codex: tokens and model from its session log", async () => {
    const runId = begin();
    const logDir = join(dir, "sessions", "2026", "12", "24");
    mkdirSync(logDir, { recursive: true });
    const at = (event: object) =>
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`;
    writeFileSync(
      join(logDir, `rollout-x-${SESSION}.jsonl`),
      at({ type: "event_msg", payload: { type: "task_started" } }) +
        at({ type: "turn_context", payload: { model: "gpt-5.5-codex" } }) +
        at({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 2000,
                cached_input_tokens: 500,
                output_tokens: 30,
              },
            },
          },
        }) +
        at({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "ok" } }),
    );
    const stderr = `OpenAI Codex\nsession id: ${SESSION}\n`;
    await run("codex", cli({ stdout: "ok\n", stderr }), { step: "auto-review" });
    expect(rows(runId)).toEqual([
      {
        runId,
        step: "auto-review",
        harness: "codex",
        model: "gpt-5.5-codex",
        durationMs: expect.any(Number),
        usage: { inputTokens: 2000, outputTokens: 30, cachedInputTokens: 500 },
      },
    ]);
  });

  test("a harness without usage gets a row without a usage object or model", async () => {
    const runId = begin();
    await run("opencode", cli({ stdout: "ok\n" }), { step: "implement" });
    expect(rows(runId)).toEqual([
      { runId, step: "implement", harness: "opencode", durationMs: expect.any(Number) },
    ]);
  });

  test("a failed and a timed-out process keep what was reported", async () => {
    const runId = begin();
    const failed = {
      ...RESULT,
      subtype: "error_during_execution",
      is_error: true,
      result: undefined,
    };
    const step = "implement";
    const exit = await run("claude-code", cli({ stdout: jsonl(INIT, failed), exitCode: 1 }), {
      step,
    });
    expect(exit).toMatchObject({ kind: "exited", code: 1 });
    const timedOut = await run(
      "claude-code",
      cli({ stdout: jsonl(INIT, REPLY), then: "sleep 30" }),
      { step },
      { timeoutMinutes: 1 / 60 },
    );
    expect(timedOut.kind).toBe("timed_out");
    // The output count of an unfinished reply is a placeholder, so it is unknown.
    expect(rows(runId).map((row) => row.usage)).toEqual([
      RESULT_USAGE,
      { inputTokens: 7, cachedInputTokens: 70, cacheWriteTokens: 700 },
    ]);
  });

  test("a CLI that cannot start leaves no row", async () => {
    const runId = begin();
    const exit = await run("claude-code", join(dir, "missing"), { step: "implement" });
    expect(exit.kind).toBe("spawn_error");
    endRun("failed");
    expect(rows(runId)).toEqual([]);
  });

  test("each verify iteration is its own row", async () => {
    const runId = begin();
    process.env.CLAUDE_CODE_MODEL = "sonnet";
    const verdict = JSON.stringify({
      approved: false,
      summary: "not yet",
      items: [{ priority: "high", category: "bug", issue: "x", suggestion: "y" }],
    });
    const path = cli({ stdout: jsonl(INIT, { ...RESULT, result: verdict }) });
    const state = {
      enableGit: true,
      committed: true,
      taskKey: "T-1",
      agentRounds: new Map(),
      artifacts: new RunArtifactRegistry(dir, dir, join(dir, "artifacts.db")),
      briefing: new DeliveryBriefing("report"),
      context: {
        taskFile: join(dir, "task.md"),
        taskContent: "task",
        prTargetBranch: "main",
        harness: harness("claude-code"),
        executablePath: path,
      },
    } as unknown as DeliveryState;
    for (let round = 0; round < 2; round++) {
      await verifyImplementation(
        state,
        {
          getDiff: () => "diff",
          runAgent: (prompt, _dir, agent, executable, options) =>
            runAgentPrompt(prompt, dir, agent, executable, options),
          parseFeedback: parseReviewFeedback,
          filterItems: (items) => items,
          readHeadSha: () => undefined,
          readBaseFile: () => undefined,
        },
        {},
      );
    }
    expect(rows(runId).map(({ step, model, usage }) => ({ step, model, usage }))).toEqual([
      { step: "verify", model: "sonnet", usage: RESULT_USAGE },
      { step: "verify", model: "sonnet", usage: RESULT_USAGE },
    ]);
  });

  test("a child process attaches both harnesses of a failover to its parent's run", async () => {
    const store = new RunStore(dbPath);
    const runId = store.createRun({ origin: "auto_merge", repo: "acme/app", prNumber: 1 });
    store.close();
    process.env[HARNESS_LOG_RUN_ID_ENV] = String(runId);
    const limit = cli({ stdout: "Claude usage limit reached\nresets 5pm\n", exitCode: 1 });
    // OpenCode stands in for the limited primary: it is not held for later tests.
    await run("opencode", limit, { step: "merge-review", model: "a/b" });
    await run("claude-code", cli({ stdout: jsonl(INIT, RESULT) }), { step: "merge-review" });
    expect(rows(runId).map(({ harness: name, model }) => [name, model])).toEqual([
      ["opencode", "a/b"],
      ["claude-code", "claude-sonnet-5-6"],
    ]);
  });

  test("nothing is recorded, or created, outside a run", async () => {
    await run("claude-code", cli({ stdout: jsonl(RESULT) }), { step: "other" });
    expect(existsSync(dbPath)).toBe(false);
    process.env[HARNESS_LOG_RUN_ID_ENV] = "99";
    new RunStore(dbPath).close();
    await run("claude-code", cli({ stdout: jsonl(RESULT) }), { step: "other" });
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT COUNT(*) AS n FROM run_agent_usage").get()).toEqual({ n: 0 });
    db.close();
  });

  test("a recording failure does not change the result", async () => {
    begin();
    const db = new Database(dbPath);
    db.run("DROP TABLE run_agent_usage");
    db.close();
    const exit = await run("claude-code", cli({ stdout: jsonl(RESULT) }), { step: "implement" });
    expect(exit).toMatchObject({ kind: "exited", code: 0, stdout: "done\n" });
  });

  test("names the step of a pull request agent after the run's origin", () => {
    expect(pullRequestStep("conflict_resolution")).toBe("conflict-resolution");
    expect(pullRequestStep("auto_merge")).toBe("merge-review");
    expect(pullRequestStep(undefined)).toBe("review-feedback");
    begin("ci_fix");
    expect(pullRequestStep(undefined)).toBe("ci-fix");
  });
});

describe("a recording process that is stopped", () => {
  /** Start a process that runs an agent for `runId`, and stop it once the agent works. */
  async function stopWhileWorking(runId: number, signal: "SIGTERM" | "SIGKILL") {
    const started = join(dir, "started");
    const pidFile = join(dir, "agent.pid");
    const path = cli({
      stdout: jsonl(INIT, REPLY),
      then: `echo $$ > "${pidFile}"\ntouch "${started}"\nexec sleep 30`,
    });
    const script = join(dir, "parent.ts");
    const src = join(import.meta.dir, "..", "src", "lib", "agent", "agent-process.ts");
    writeFileSync(
      script,
      `import { runAgentProcess } from ${JSON.stringify(src)};
import { getHarness } from ${JSON.stringify(Bun.resolveSync("@devintern/agent-harness", import.meta.dir))};
await runAgentProcess(
  { resolvedPath: ${JSON.stringify(path)}, args: ["-p", "x"], spawnOptions: { stdio: ["ignore", "pipe", "pipe"] } },
  { harness: getHarness("claude-code")!, call: { step: "conflict-resolution" }, timeoutMinutes: 1 },
);`,
    );
    const parent = Bun.spawn([process.execPath, script], {
      cwd: dir,
      // A killed process cannot remove its agent's temp directory; `dir` is removed.
      env: { ...process.env, [HARNESS_LOG_RUN_ID_ENV]: String(runId), TMPDIR: dir },
      stdout: "ignore",
      stderr: "inherit",
    });
    const deadline = Date.now() + 15_000;
    while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(20);
    await Bun.sleep(200);
    parent.kill(signal);
    await parent.exited;
    try {
      process.kill(Number(await Bun.file(pidFile).text()), "SIGKILL");
    } catch {
      // Already gone.
    }
    return parent.signalCode;
  }

  test("SIGTERM records what was reported, and still ends the process", async () => {
    const store = new RunStore(dbPath);
    const runId = store.createRun({ origin: "conflict_resolution" });
    expect(await stopWhileWorking(runId, "SIGTERM")).toBe("SIGTERM");
    expect(store.agentUsage.list(runId)).toEqual([
      {
        runId,
        step: "conflict-resolution",
        harness: "claude-code",
        model: "claude-sonnet-5-6",
        durationMs: expect.any(Number),
        usage: { inputTokens: 7, cachedInputTokens: 70, cacheWriteTokens: 700 },
      },
    ]);
    store.close();
  }, 30_000);

  test("SIGKILL leaves a row without usage once the run is settled", async () => {
    const store = new RunStore(dbPath);
    const runId = store.createRun({ origin: "conflict_resolution" });
    await stopWhileWorking(runId, "SIGKILL");
    expect(store.agentUsage.list(runId)).toEqual([]);
    store.finishRun(runId, "failed", "killed");
    const [row] = store.agentUsage.list(runId);
    expect(row).toMatchObject({ step: "conflict-resolution", harness: "claude-code" });
    expect(row?.usage).toBeUndefined();
    expect(row?.durationMs).toBeGreaterThan(0);
    store.close();
  }, 30_000);
});

describe("run_agent_usage storage", () => {
  test("adds the table to an existing database and reads one that lacks it", () => {
    const created = new RunStore(dbPath);
    const old = created.createRun({ origin: "task", taskKey: "OLD-1" });
    created.close();
    const db = new Database(dbPath);
    db.run("DROP TABLE run_agent_usage");
    db.close();
    expect(rows(old)).toEqual([]);

    const migrated = new RunStore(dbPath);
    expect(migrated.getRun(old)?.taskKey).toBe("OLD-1");
    expect(migrated.agentUsage.list(old)).toEqual([]);
    const id = migrated.agentUsage.start({ runId: old, step: "implement", harness: "codex" }, 1);
    migrated.agentUsage.finish(id!, { durationMs: 5, usage: { inputTokens: 0 } });
    // A reported zero is a count; what was not reported stays absent.
    expect(migrated.agentUsage.list(old)).toEqual([
      { runId: old, step: "implement", harness: "codex", durationMs: 5, usage: { inputTokens: 0 } },
    ]);
    migrated.close();
  });

  test("adds the cache-write column to an existing table; its rows stay unknown", () => {
    const created = new RunStore(dbPath);
    const runId = created.createRun({ origin: "task", taskKey: "OLD-1" });
    const add = (store: RunStore, usage: RunAgentUsage["usage"]) => {
      const id = store.agentUsage.start({ runId, step: "implement", harness: "claude-code" }, 1);
      store.agentUsage.finish(id!, { durationMs: 5, usage });
    };
    add(created, { inputTokens: 1, cachedInputTokens: 2 });
    created.close();
    const db = new Database(dbPath);
    db.run("ALTER TABLE run_agent_usage DROP COLUMN cache_write_tokens");
    db.close();

    // Read before a writer migrated it.
    const old = { inputTokens: 1, cachedInputTokens: 2 };
    const reader = new RunStore(dbPath, { readonly: true });
    expect(reader.agentUsage.list(runId).map(({ usage }) => usage)).toEqual([old]);
    expect(reader.agentUsageBreakdown({ runId }).groups[0]?.usage).toEqual(old);
    expect(reader.prWork.work([runId]).get(runId)?.calls[0]?.usage).toEqual(old);
    reader.close();

    new RunStore(dbPath).close();
    const migrated = new RunStore(dbPath);
    add(migrated, { cacheWriteTokens: 0 });
    add(migrated, { cacheWriteTokens: 21_000 });
    expect(migrated.agentUsage.list(runId).map(({ usage }) => usage)).toEqual([
      old,
      { cacheWriteTokens: 0 },
      { cacheWriteTokens: 21_000 },
    ]);
    migrated.close();
  });

  test("rows are deleted with their run", () => {
    const store = new RunStore(dbPath);
    const [gone, kept] = [1, 2].map(() => store.createRun({ origin: "auto_merge" })) as [
      number,
      number,
    ];
    for (const runId of [gone, kept]) {
      const id = store.agentUsage.start({ runId, step: "merge-review", harness: "codex" }, 1);
      store.agentUsage.finish(id!, { durationMs: 5 });
    }
    store.discardRun(gone);
    store.close();
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT run_id FROM run_agent_usage").all()).toEqual([{ run_id: kept }]);
    db.close();
  });
});
