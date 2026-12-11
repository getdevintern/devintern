/**
 * End-to-end coverage for the agent outcome marker: the real CLI runs a
 * materialized markdown task against a stub agent, and the run record in an
 * isolated queue database must reflect what the agent reported. Covers the
 * two shapes automations run in: `--no-git` (`open_pr = false`) and
 * `--allow-no-changes` in a git checkout (a no-op delivery).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { RunStore } from "../src/lib/state/run-recorder";
import type { RunRecord, RunStageRecord } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { createTaskActionedGate } from "../src/lib/task/actioned-state";
import { MarkdownTaskTrackerClient } from "../src/lib/trackers/markdown/markdown-task-tracker-client";
import { RUN_OUTCOME_FILE_ENV, readRunOutcomeHint } from "../src/lib/worker/run-outcome-protocol";
import { ACTIONED_SOURCE_ENV } from "../src/lib/workspace/env";

const CLI_PATH = join(__dirname, "..", "src", "index.ts");
const CLI_TIMEOUT_MS = 30_000;
const ACTIONED_SOURCE = "test-outcome-cli";

const SUMMARY = `<!-- devintern:summary:start -->
## Why
Release the package.
## What changed
Nothing was published.
## Scope
Release only.
## Tradeoffs
None.
## Blast Radius
None.
## Verification
Ran the release checks.
<!-- devintern:summary:end -->`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "outcome-cli-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write an executable stub agent that prints `stdout` (and `stderr`) and exits 0. */
function writeStubAgent(stdout: string, stderr = ""): string {
  const reportPath = join(dir, "agent-report.txt");
  writeFileSync(reportPath, stdout);
  const errorPath = join(dir, "agent-error.txt");
  writeFileSync(errorPath, stderr);
  const agentPath = join(dir, "agent.sh");
  writeFileSync(agentPath, `#!/bin/sh\ncat "${reportPath}"\ncat "${errorPath}" >&2\nexit 0\n`);
  chmodSync(agentPath, 0o755);
  return agentPath;
}

/** Git identity for fixture commits and the CLI: CI runners have no global one. */
const GIT_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn({
    cmd: ["git", ...args],
    cwd,
    env: { ...process.env, ...GIT_IDENTITY_ENV },
    stdout: "ignore",
    stderr: "pipe",
  });
  const code = await proc.exited;
  if (code !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${await new Response(proc.stderr).text()}`);
}

interface CliRun {
  exitCode: number;
  output: string;
  run: RunRecord;
  outcomeStage?: RunStageRecord;
  hint: ReturnType<typeof readRunOutcomeHint>;
}

const PLAIN_TASK = "# Release\n\nPublish the next release.\n";

async function runCli(
  agentStdout: string,
  flags: string[],
  cwd = dir,
  taskContent = PLAIN_TASK,
  extraEnv: Record<string, string> = {},
): Promise<CliRun> {
  const dbPath = join(dir, "queue.db");
  const hintPath = join(dir, "outcome.json");
  const taskFile = join(cwd, "release.md");
  writeFileSync(taskFile, taskContent);
  const proc = Bun.spawn({
    cmd: ["bun", CLI_PATH, taskFile, "--skip-clarity-check", ...flags],
    cwd,
    env: {
      ...process.env,
      DEVINTERN_SKIP_LICENSE_CHECK: "1",
      DEVINTERN_NO_UPDATE: "1",
      DEVINTERN_OUTPUT_DIR: join(dir, "output"),
      WEBHOOK_QUEUE_DB: dbPath,
      [RUN_OUTCOME_FILE_ENV]: hintPath,
      ...GIT_IDENTITY_ENV,
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), CLI_TIMEOUT_MS);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const store = new RunStore(dbPath, { readonly: true });
  try {
    const [run] = store.listRuns();
    if (!run) throw new Error(`no run recorded\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    return {
      exitCode,
      output: stdout + stderr,
      run,
      outcomeStage: store.listStages(run.id).find((stage) => stage.stage === "outcome"),
      hint: readRunOutcomeHint(hintPath),
    };
  } finally {
    store.close();
  }
}

const BLOCKED = `${SUMMARY}\n<!-- devintern:outcome status=blocked reason="the unit test gate did not pass" -->\n`;

/** A git checkout with one commit; the task file and run artifacts are ignored. */
async function initCheckout(): Promise<void> {
  await git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), "output/\nqueue.db*\noutcome.json\nagent*\nrelease.md\n");
  await git(dir, "add", ".gitignore");
  await git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
}

const SHAPES: Array<{ name: string; flags: () => Promise<string[]> }> = [
  { name: "--no-git (open_pr = false)", flags: async () => ["--no-git"] },
  {
    name: "--no-git --allow-no-changes",
    flags: async () => ["--no-git", "--allow-no-changes"],
  },
  {
    name: "--allow-no-changes in a git checkout",
    flags: async () => {
      await initCheckout();
      return ["--allow-no-changes"];
    },
  },
];

describe("agent outcome marker → run status", () => {
  for (const shape of SHAPES) {
    describe(shape.name, () => {
      test("status=blocked records an escalated run with the reason", async () => {
        const flags = await shape.flags();
        const result = await runCli(BLOCKED, [...flags, "--agent-path", writeStubAgent(BLOCKED)]);
        expect(result.exitCode).toBe(0);
        expect(result.run.status).toBe("escalated");
        expect(result.run.outcomeReason).toBe("blocked: the unit test gate did not pass");
        expect(result.outcomeStage?.status).toBe("escalated");
        expect(result.outcomeStage?.summary).toBe("blocked: the unit test gate did not pass");
        expect(result.hint).toEqual({
          status: "escalated",
          reason: "blocked: the unit test gate did not pass",
        });
      }, 40_000);

      test("no marker keeps a succeeded run", async () => {
        const flags = await shape.flags();
        const result = await runCli(SUMMARY, [...flags, "--agent-path", writeStubAgent(SUMMARY)]);
        expect(result.exitCode).toBe(0);
        expect(result.run.status).toBe("succeeded");
        expect(result.run.outcomeReason).toBeUndefined();
        expect(result.hint?.status).toBe("succeeded");
      }, 40_000);
    });
  }

  test("status=noop keeps a succeeded run and records the reason", async () => {
    const report = `${SUMMARY}\n<!-- devintern:outcome status=noop reason="main is green" -->\n`;
    const result = await runCli(report, ["--no-git", "--agent-path", writeStubAgent(report)]);
    expect(result.run.status).toBe("succeeded");
    expect(result.run.outcomeReason).toBe("noop: main is green");
  }, 40_000);

  test("a malformed marker keeps a succeeded run", async () => {
    const report = `${SUMMARY}\n<!-- devintern:outcome status=BLOCKED reason=unquoted -->\n`;
    const result = await runCli(report, ["--no-git", "--agent-path", writeStubAgent(report)]);
    expect(result.run.status).toBe("succeeded");
  }, 40_000);

  test("status=partial stays succeeded and records the reason", async () => {
    const report = `${SUMMARY}\n<!-- devintern:outcome status=partial reason="one of two tickets created" -->\n`;
    const result = await runCli(report, ["--no-git", "--agent-path", writeStubAgent(report)]);
    expect(result.run.status).toBe("succeeded");
    expect(result.run.outcomeReason).toBe("partial: one of two tickets created");
  }, 40_000);

  describe("markdown task status", () => {
    const TASK_WITH_STATUS = "---\nstatus: Todo\n---\n# Release\n\nPublish the next release.\n";
    const taskStatus = () =>
      /^status:\s*(.+)$/m.exec(readFileSync(join(dir, "release.md"), "utf8"))?.[1]?.trim();

    test("status=blocked leaves the task file out of Done", async () => {
      const result = await runCli(
        BLOCKED,
        ["--no-git", "--agent-path", writeStubAgent(BLOCKED)],
        dir,
        TASK_WITH_STATUS,
      );
      expect(result.run.status).toBe("escalated");
      expect(taskStatus()).not.toBe("Done");
    }, 40_000);

    const HALTS = [
      {
        name: "a report ending in a question",
        stdout:
          "I prepared the release notes and bumped the version.\nThe build passes and the changelog is up to date.\n\nWhich registry should I publish to?\n",
        stderr: "",
        reason: "agent needs input to continue; handed back to a human",
      },
      {
        name: "max turns reported on stderr with empty stdout",
        stdout: "",
        stderr: "Error: Reached max turns (10)\n",
        reason: "agent reached the max turns limit; handed back to a human",
      },
    ];

    for (const halt of HALTS) {
      test(`${halt.name} escalates and leaves the task file out of Done`, async () => {
        const result = await runCli(
          halt.stdout,
          ["--no-git", "--agent-path", writeStubAgent(halt.stdout, halt.stderr)],
          dir,
          TASK_WITH_STATUS,
          { [ACTIONED_SOURCE_ENV]: ACTIONED_SOURCE },
        );
        expect(result.exitCode).toBe(0);
        expect(result.run.status).toBe("escalated");
        expect(result.run.outcomeReason).toBe(halt.reason);
        expect(result.hint?.status).toBe("escalated");
        expect(taskStatus()).not.toBe("Done");
        // A poll whose query ignores status must not run the halted task again.
        const state = new WorkerState(join(dir, "queue.db"));
        try {
          const gate = createTaskActionedGate({
            getTracker: () => new MarkdownTaskTrackerClient({ tasksDirectory: dir }),
            workerState: state,
            source: ACTIONED_SOURCE,
          });
          expect(state.getTaskActioned(ACTIONED_SOURCE, "release")?.verified).toBe(true);
          expect(await gate("release")).toBe(true);
          const taskFile = join(dir, "release.md");
          writeFileSync(taskFile, `${readFileSync(taskFile, "utf8")}\nUse the public registry.\n`);
          expect(await gate("release")).toBe(false);
        } finally {
          state.close();
        }
      }, 40_000);
    }

    test("a clean run still marks the task file Done", async () => {
      const result = await runCli(
        SUMMARY,
        ["--no-git", "--agent-path", writeStubAgent(SUMMARY)],
        dir,
        TASK_WITH_STATUS,
      );
      expect(result.run.status).toBe("succeeded");
      expect(taskStatus()).toBe("Done");
    }, 40_000);
  });
});

describe("no-change run in a git checkout without --allow-no-changes", () => {
  const NOOP = `${SUMMARY}\n<!-- devintern:outcome status=noop reason="already merged in #283" -->\n`;
  const IN_SCOPE: Array<{ name: string; env: Record<string, string> }> = [
    { name: "ad-hoc task", env: { DEVINTERN_RUN_ORIGIN: "local" } },
    {
      name: "scheduled automation",
      env: { DEVINTERN_RUN_ORIGIN: "scheduled", DEVINTERN_AUTOMATION_ID: "nightly" },
    },
  ];

  for (const shape of IN_SCOPE) {
    describe(shape.name, () => {
      test("status=noop records a succeeded run with a noop: reason", async () => {
        await initCheckout();
        const result = await runCli(
          NOOP,
          ["--agent-path", writeStubAgent(NOOP)],
          dir,
          PLAIN_TASK,
          shape.env,
        );
        expect(result.exitCode).toBe(0);
        expect(result.run.status).toBe("succeeded");
        expect(result.run.outcomeReason).toBe("noop: already merged in #283");
        expect(result.hint).toEqual({
          status: "succeeded",
          reason: "noop: already merged in #283",
        });
      }, 40_000);

      test("status=blocked records an escalated run", async () => {
        await initCheckout();
        const result = await runCli(
          BLOCKED,
          ["--agent-path", writeStubAgent(BLOCKED)],
          dir,
          PLAIN_TASK,
          shape.env,
        );
        expect(result.run.status).toBe("escalated");
        expect(result.run.outcomeReason).toBe("blocked: the unit test gate did not pass");
      }, 40_000);

      test("no marker still fails with Implementation was not committed", async () => {
        await initCheckout();
        const result = await runCli(
          SUMMARY,
          ["--agent-path", writeStubAgent(SUMMARY)],
          dir,
          PLAIN_TASK,
          shape.env,
        );
        expect(result.run.status).toBe("failed");
        expect(result.output).toContain("Implementation was not committed");
      }, 40_000);
    });
  }

  test("a run outside an ad-hoc task or automation still fails on status=noop", async () => {
    await initCheckout();
    const result = await runCli(NOOP, ["--agent-path", writeStubAgent(NOOP)]);
    expect(result.run.status).toBe("failed");
    expect(result.output).toContain("Implementation was not committed");
  }, 40_000);
});
