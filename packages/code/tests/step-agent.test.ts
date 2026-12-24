/**
 * The agent `verify` and `auto-review` run on. Fake CLIs named after two
 * harnesses record how they were started, so the tests see the real argv.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHarness, UsageLimitError } from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";

import { resetHeldUsageLimits } from "../src/lib/agent/harness-limit-hold";
import { HARNESS_CHAIN_ENV, resolveAgentEffort, resolveAgentModel } from "../src/lib/agent/model";
import {
  clearAgentRuntimeOverrides,
  getAgentRuntimeOverrides,
  setAgentRuntimeOverrides,
} from "../src/lib/agent/runtime-overrides";
import { repairModel, runJudgingPass } from "../src/lib/agent/step-agent";
import { runAgentPrompt } from "../src/lib/review/agent-prompt";
import { runAutoReviewLoop } from "../src/lib/review/auto-review-loop";
import {
  beginRun,
  endRun,
  getActiveRunContext,
  resetRunRecorder,
} from "../src/lib/state/run-recorder";
import { RunStore } from "../src/lib/state/run-store";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import {
  readReportedUsageLimit,
  readStepHarnessSuccesses,
  readStepUsageLimits,
  USAGE_LIMIT_FILE_ENV,
  WORKER_CHILD_ENV,
  writeStepHarnessSuccess,
  writeUsageLimitHint,
} from "../src/lib/worker/usage-limit-protocol";
import { resetWorkerFailover, startWorkerFailover } from "../src/lib/worker/failover";
import { runWithFailover } from "../src/lib/worker/failover-run";
import type { StepAgentOptions } from "../src/types/settings";

const ENV = [
  "WEBHOOK_QUEUE_DB",
  "AGENT_SANDBOX",
  "AGENT_HARNESS",
  "AGENT_MODEL",
  "AGENT_EFFORT",
  "AGENT_CLI_PATH",
  "CLAUDE_CLI_PATH",
  "CLAUDE_CODE_MODEL",
  "CLAUDE_CODE_CLI_PATH",
  "CODEX_MODEL",
  "CODEX_CLI_PATH",
  "CODEX_HOME",
  HARNESS_CHAIN_ENV,
  WORKER_CHILD_ENV,
  USAGE_LIMIT_FILE_ENV,
];
const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
const APPROVED = '{"summary":"ok","items":[],"approved":true}';
const LIMIT = "You've hit your usage limit. Try again later.";

let dir: string;
let hintPath: string;

/** A fake CLI that logs its arguments and answers with `script`. */
function cli(name: string, script: string): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/bin/sh\ncase "$1" in --version) echo 1.0.0; exit 0;; esac\n` +
      `printf '%s ' "$@" | tr '\\n' ' ' >> "${path}.log"; echo >> "${path}.log"\n${script}\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

function calls(name: string): string[] {
  const log = join(dir, `${name}.log`);
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

function harness(name: string): AgentHarness {
  const found = getHarness(name);
  if (!found) throw new Error(`no harness ${name}`);
  return found;
}

/** The run implements on Codex. */
function judge(step: StepAgentOptions | undefined): Promise<string> {
  return runJudgingPass(runAgentPrompt, {
    step,
    own: { harness: harness("codex"), path: join(dir, "codex") },
    prompt: "judge",
    workingDir: dir,
    options: { label: "verify", verdict: true, usageStep: "verify" },
  });
}

/** Make this process a worker child running on `active`. */
function workerChild(active: string, chain: string): void {
  process.env[WORKER_CHILD_ENV] = "1";
  process.env[USAGE_LIMIT_FILE_ENV] = hintPath;
  process.env.AGENT_HARNESS = active;
  process.env[HARNESS_CHAIN_ENV] = chain;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "step-agent-"));
  hintPath = join(dir, "hint.json");
  for (const key of ENV) delete process.env[key];
  process.env.AGENT_SANDBOX = "none";
  process.env.AGENT_HARNESS = "codex";
  process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
  process.env.CODEX_HOME = dir;
  process.env.CLAUDE_CODE_CLI_PATH = cli("claude", `echo '${APPROVED}'`);
  cli("codex", `echo '${APPROVED}'`);
  setAgentRuntimeOverrides({ model: "task-model", harness: "codex", effort: "low" });
});

afterEach(() => {
  resetHeldUsageLimits();
  clearAgentRuntimeOverrides();
  resetRunRecorder();
  rmSync(dir, { recursive: true, force: true });
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

/** What every later step sees is still the task's selection. */
function expectNoLeak(): void {
  expect(getAgentRuntimeOverrides()).toEqual({
    model: "task-model",
    harness: "codex",
    effort: "low",
  });
  expect(resolveAgentModel("codex")).toBe("task-model");
  expect(resolveAgentModel("claude-code")).toBeUndefined();
  expect(resolveAgentEffort()).toBe("low");
}

describe("judging pass", () => {
  test("without options it uses the task's harness, model and effort", async () => {
    await judge({ fixModel: "opus" });
    expect(calls("codex")).toHaveLength(1);
    expect(calls("codex")[0]).toContain("task-model");
    expect(calls("codex")[0]).toContain("low");
    expect(calls("claude")).toEqual([]);
  });

  test("a step model and effort win over the task's and the environment's", async () => {
    process.env.CODEX_MODEL = "env-model";
    process.env.AGENT_EFFORT = "medium";
    await judge({ model: "judge-model", effort: "high" });
    expect(calls("codex")[0]).toContain("judge-model");
    expect(calls("codex")[0]).toContain("high");
    expect(calls("codex")[0]).not.toContain("task-model");
    expectNoLeak();
  });

  test("a step harness runs with its model and records what ran", async () => {
    beginRun({ origin: "task", taskKey: "T-1" });
    const runId = getActiveRunContext()!.id;
    await judge({ harness: "claude-code", model: "sonnet", effort: "medium" });
    endRun("succeeded", "done");
    expect(calls("claude")[0]).toContain("--model sonnet");
    expect(calls("codex")).toEqual([]);
    const store = new RunStore(process.env.WEBHOOK_QUEUE_DB, { readonly: true });
    const [row] = store.agentUsage.list(runId);
    store.close();
    expect(row).toMatchObject({
      step: "verify",
      harness: "claude-code",
      model: "sonnet",
      effort: "medium",
    });
    expectNoLeak();
  });

  test("a harness switch without a model drops the task's model and AGENT_MODEL", async () => {
    process.env.AGENT_MODEL = "global-model";
    await judge({ harness: "claude-code" });
    expect(calls("claude")[0]).not.toContain("--model");
    process.env.CLAUDE_CODE_MODEL = "haiku";
    await judge({ harness: "claude-code" });
    expect(calls("claude")[1]).toContain("--model haiku");
  });

  test("a failed pass throws and leaks nothing", async () => {
    // Prints first, so it counts as an agent that ran and failed.
    cli("claude", "echo working; sleep 0.1; exit 1");
    await expect(judge({ harness: "claude-code", model: "sonnet" })).rejects.toThrow(
      "exited with code 1",
    );
    expect(calls("codex")).toEqual([]);
    expectNoLeak();
  });
});

describe("failover of a step harness", () => {
  test("a usage limit moves the pass to the run's harness without the step's model", async () => {
    workerChild("codex", "codex");
    cli("claude", `echo "${LIMIT}"; exit 1`);
    const step = { harness: "claude-code", model: "sonnet" };
    expect(await judge(step)).toContain("approved");
    expect(calls("claude")).toHaveLength(1);
    expect(calls("codex")[0]).toContain("task-model");
    expect(calls("codex")[0]).not.toContain("sonnet");
    // Known to be limited now: the next pass does not start it again.
    await judge(step);
    expect(calls("claude")).toHaveLength(1);
    expect(calls("codex")).toHaveLength(2);
    // The worker learns which harness was limited, not that the run's was.
    expect(Object.keys(readStepUsageLimits(hintPath))).toEqual(["claude-code"]);
    expect(readReportedUsageLimit(hintPath)).toBeUndefined();
    expectNoLeak();
  });

  test("a harness the worker already recorded as limited is not started", async () => {
    workerChild("codex", "codex,claude-code");
    const queue = new WebhookQueue({ dbPath: process.env.WEBHOOK_QUEUE_DB });
    queue.setRateLimit("claude-code", Date.now() + 60_000);
    queue.close();
    await judge({ harness: "claude-code", model: "sonnet" });
    expect(calls("claude")).toEqual([]);
    expect(calls("codex")).toHaveLength(1);
  });

  test("a CLI that is missing or cannot start is replaced by the run's harness", async () => {
    cli("claude", 'echo "Invalid API key" >&2; exit 1');
    await judge({ harness: "claude-code", model: "sonnet" });
    process.env.CLAUDE_CODE_CLI_PATH = "devintern-no-such-cli";
    await judge({ harness: "claude-code", model: "sonnet" });
    expect(calls("codex")).toHaveLength(2);
    expect(calls("codex").join()).not.toContain("sonnet");
    expectNoLeak();
  });

  test("a limit on the run's harness still propagates to the worker", async () => {
    workerChild("codex", "codex,claude-code");
    cli("codex", `echo "${LIMIT}"; exit 1`);
    await expect(judge({ model: "judge-model" })).rejects.toBeInstanceOf(UsageLimitError);
    expectNoLeak();
  });

  test("on a fallback harness, models written without a harness are dropped", async () => {
    clearAgentRuntimeOverrides();
    workerChild("codex", "claude-code,codex");
    await judge({ model: "sonnet", effort: "high" });
    expect(calls("codex")[0]).not.toContain("sonnet");
    expect(calls("codex")[0]).toContain("high");
    expect(repairModel({ fixModel: "opus" }, "codex")).toBeUndefined();
    // Naming the harness says the model is meant for it.
    await judge({ harness: "codex", model: "gpt" });
    expect(calls("codex")[1]).toContain("gpt");
  });
});

describe("a task that names its own harness", () => {
  for (const [name, configured, chain] of [
    ["one-shot run", "claude-code", undefined],
    ["single-entry chain", "claude-code", "claude-code"],
    ["multi-entry chain", "claude-code", "claude-code,grok"],
  ] as const) {
    test(`${name}: models written without a harness are dropped`, async () => {
      setAgentRuntimeOverrides({ model: null, harness: "codex" });
      process.env.AGENT_HARNESS = configured;
      if (chain) process.env[HARNESS_CHAIN_ENV] = chain;
      expect(repairModel({ fixModel: "opus" }, "codex")).toBeUndefined();
      expect(repairModel({ fixModel: "opus" }, "claude-code")).toBe("opus");
      await judge({ model: "sonnet" });
      expect(calls("codex")[0]).not.toContain("sonnet");
      await judge({ harness: "codex", model: "gpt" });
      expect(calls("codex")[1]).toContain("gpt");
    });
  }
});

describe("the worker", () => {
  afterEach(resetWorkerFailover);

  const HOUR = 3_600_000;

  /** A worker on Codex; each run judges on Claude Code and reports through the hint file. */
  async function stepWorker() {
    const clock = { now: Date.now() };
    const codex = { name: "codex", harness: harness("codex"), path: "codex", installed: true };
    const failover = await startWorkerFailover({
      chain: { entries: [codex], parsed: ["codex"], issues: [], multiHarness: false },
      now: () => clock.now,
    });
    /** Run a child whose judging passes answer with `scripts`; returns Claude Code's cooldown. */
    const run = async (...scripts: string[]): Promise<number | null> => {
      clock.now += 7 * 24 * HOUR;
      const result = await runWithFailover(async (env) => {
        workerChild("codex", "codex");
        process.env[USAGE_LIMIT_FILE_ENV] = env[USAGE_LIMIT_FILE_ENV];
        for (const script of scripts) {
          cli("claude", script);
          await judge({ harness: "claude-code" });
        }
        // The child process ends here and takes its own holds with it.
        resetHeldUsageLimits();
        delete process.env[WORKER_CHILD_ENV];
        return 0;
      }, {});
      expect(result).toBe("ok");
      expect(failover.limitedUntil("codex")).toBeNull();
      const until = failover.limitedUntil("claude-code");
      return until === null ? null : until - clock.now;
    };
    return { failover, run };
  }

  const OK = `echo '${APPROVED}'`;
  const LIMITED = `echo "${LIMIT}"; exit 1`;

  test("a completed step pass resets its harness's limit streak", async () => {
    const { run } = await stepWorker();
    expect(await run(LIMITED)).toBe(HOUR / 6);
    expect(await run(LIMITED)).toBe(HOUR);
    expect(await run(LIMITED)).toBe(2 * HOUR);
    expect(await run(OK)).toBeNull();
    expect(await run(LIMITED)).toBe(HOUR / 6);
    expect(await run(LIMITED)).toBe(HOUR);
    // A pass that completed before the limit in the same run counts too.
    expect(await run(OK, LIMITED)).toBe(HOUR / 6);
  });

  test("a success-only hint file is not a limit of the run's harness", () => {
    process.env[USAGE_LIMIT_FILE_ENV] = hintPath;
    writeStepHarnessSuccess("claude-code");
    expect(readReportedUsageLimit(hintPath)).toBeUndefined();
    expect(readStepHarnessSuccesses(hintPath)).toEqual(["claude-code"]);
    // The run's own limit keeps the entry; a success after a step limit replaces it.
    writeUsageLimitHint(new UsageLimitError("in 2 hours"), "grok");
    writeStepHarnessSuccess("grok");
    writeUsageLimitHint(new UsageLimitError("in 3 hours"));
    expect(readReportedUsageLimit(hintPath)?.resetsAt).toBe("in 3 hours");
    expect(readStepHarnessSuccesses(hintPath)).toEqual(["claude-code", "grok"]);
    expect(readStepUsageLimits(hintPath)).toEqual({});
  });

  test("charges a step's limit to the step's harness, not to the run's", async () => {
    const entry = (name: string) => ({ name, harness: harness(name), path: name, installed: true });
    const failover = await startWorkerFailover({
      chain: {
        entries: [entry("codex"), entry("claude-code")],
        parsed: ["codex", "claude-code"],
        issues: [],
        multiHarness: true,
      },
    });
    const spawned: Array<string | undefined> = [];
    const untilMs = Date.now() + 3_600_000;
    const result = await runWithFailover(async (env) => {
      spawned.push(env.AGENT_HARNESS);
      writeFileSync(
        env[USAGE_LIMIT_FILE_ENV]!,
        JSON.stringify({ steps: { "claude-code": { untilMs, source: "event" } } }),
      );
      return 0;
    }, {});
    expect(result).toBe("ok");
    expect(spawned).toEqual(["codex"]);
    expect(failover.limitedUntil("claude-code")).toBe(untilMs);
    expect(failover.limitedUntil("codex")).toBeNull();
    expect(failover.activeName).toBe("codex");
  });

  test("a later limit of the run's harness keeps the step's", () => {
    process.env[USAGE_LIMIT_FILE_ENV] = hintPath;
    writeUsageLimitHint(new UsageLimitError("in 2 hours"), "claude-code");
    writeUsageLimitHint(new UsageLimitError("in 3 hours"));
    expect(readReportedUsageLimit(hintPath)?.resetsAt).toBe("in 3 hours");
    expect(readStepUsageLimits(hintPath)["claude-code"]?.resetsAt).toBe("in 2 hours");
  });
});

describe("auto-review", () => {
  const finding =
    '{"summary":"s","approved":false,"items":[{"priority":"high","category":"bug","issue":"i","suggestion":"f"}]}';

  async function review(stepAgent: StepAgentOptions): Promise<void> {
    cli(
      "claude",
      `if [ -e "${dir}/reviewed" ]; then echo '${APPROVED}'; else touch "${dir}/reviewed"; echo '${finding}'; fi`,
    );
    cli("codex", "echo fixed");
    const result = await runAutoReviewLoop(
      {
        repository: "local/repo",
        prNumber: 0,
        prBranch: "b",
        baseBranch: "main",
        harness: harness("codex"),
        executablePath: join(dir, "codex"),
        stepAgent,
        workingDir: dir,
        outputDir: dir,
        skipPush: true,
      },
      {
        getPRDiff: () => "diff",
        runAgentPrompt,
        assertOnExpectedBranch: () => {},
        commitChanges: () => {},
        amendCommit: () => {},
        pushChanges: () => {},
        waitForPush: async () => {},
        readHeadSha: () => undefined,
      },
    );
    expect(result.success).toBe(true);
    // Both reviews on the step's agent, the fix between them on the run's.
    expect(calls("claude")).toHaveLength(2);
    expect(calls("codex")).toHaveLength(1);
  }

  test("fixes run on the implementation's harness and model", async () => {
    await review({ harness: "claude-code", model: "sonnet" });
    expect(calls("codex")[0]).toContain("task-model");
    expectNoLeak();
  });

  test("fixModel changes only the fix's model", async () => {
    await review({ harness: "claude-code", model: "sonnet", fixModel: "gpt-fix" });
    expect(calls("claude").every((call) => call.includes("--model sonnet"))).toBe(true);
    expect(calls("codex")[0]).toContain("gpt-fix");
    expect(calls("codex")[0]).toContain("low");
    expectNoLeak();
  });
});
