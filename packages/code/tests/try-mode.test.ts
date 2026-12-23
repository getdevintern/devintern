import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isAutomatedEnvironment } from "../src/lib/config/env-detector";
import {
  TRY_TASK_COUNT,
  buildSuggestionPrompt,
  foregroundRunBlocker,
  parseSuggestions,
  renderTryTaskFile,
  suggestTasks,
  tryRepoName,
  tryTasksDir,
  writeTryTasks,
} from "../src/lib/init/try-mode";
import { SAMPLE_TASK_TITLE } from "../src/lib/init/worker-init-first-task";
import type { PromptRun } from "../src/lib/init/worker-init-run";
import { tryStep } from "../src/lib/init/worker-init-try";
import type { RunOutcomeHint } from "../src/lib/worker/run-outcome-protocol";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "try-mode-"));
  dirs.push(dir);
  return dir;
}

const THREE = JSON.stringify({
  tasks: [1, 2, 3, 4].map((n) => ({
    title: `Task ${n}`,
    summary: `Do ${n}`,
    files: ["src/a.ts"],
    acceptance: ["it works"],
  })),
});

describe("folder location", () => {
  test("is under the workspace, per repository, never in the checkout", () => {
    expect(tryTasksDir("/home/u/.devintern", "acme-app")).toBe(
      "/home/u/.devintern/try/acme-app/tasks",
    );
  });

  test("the repository name is the checkout directory, made path-safe", () => {
    expect(tryRepoName("/work/Acme App!")).toBe("Acme-App");
    expect(tryRepoName("/")).toBe("repo");
  });
});

describe("suggestion scan", () => {
  test("the prompt is read-only and asks for JSON", () => {
    const prompt = buildSuggestionPrompt();
    expect(prompt).toContain("read-only");
    expect(prompt).toContain('"tasks"');
  });

  test("parses fenced JSON after narration and keeps at most three", () => {
    const parsed = parseSuggestions(`Looking around...\n\`\`\`json\n${THREE}\n\`\`\``);
    expect(parsed.map((task) => task.title)).toEqual(["Task 1", "Task 2", "Task 3"]);
    expect(parsed).toHaveLength(TRY_TASK_COUNT);
  });

  test("drops entries without a title or summary", () => {
    const text = JSON.stringify({ tasks: [{ title: "x" }, { title: "ok", summary: "why" }] });
    expect(parseSuggestions(text).map((task) => task.title)).toEqual(["ok"]);
    const wrapped = JSON.stringify({
      type: "result",
      result: `Here:\n\`\`\`json\n${THREE}\n\`\`\``,
    });
    expect(parseSuggestions(wrapped)).toHaveLength(3);
  });

  test("uses the agent's tasks when the scan works", async () => {
    const result = await suggestTasks("/repo", { scan: async () => THREE });
    expect(result.source).toBe("agent");
    expect(result.suggestions).toHaveLength(3);
  });

  test.each([
    ["the scan throws", async () => Promise.reject(new Error("timed out"))],
    ["the output is not JSON", async () => "no idea"],
    ["no tasks are found", async () => '{"tasks": []}'],
  ])("falls back to the CONTRIBUTING sample when %s", async (_name, scan) => {
    const result = await suggestTasks("/repo", { scan });
    expect(result.source).toBe("fallback");
    expect(result.suggestions.map((task) => task.title)).toEqual([SAMPLE_TASK_TITLE]);
    expect(result.reason).toBeTruthy();
  });

  test("falls back when no scan is available", async () => {
    expect((await suggestTasks("/repo", {})).source).toBe("fallback");
  });
});

describe("task files", () => {
  test("carry status todo, what and why, files, and acceptance", () => {
    const text = renderTryTaskFile({
      title: "Add a test",
      summary: "Cover parse().",
      files: ["src/parse.ts"],
      acceptance: ["bun test passes"],
    });
    expect(text).toContain("status: todo");
    expect(text).toContain("# Add a test");
    expect(text).toContain("- `src/parse.ts`");
    expect(text).toContain("- bun test passes");
  });

  test("are written to the folder without overwriting earlier files", () => {
    const dir = join(tmp(), "try", "app", "tasks");
    const suggestion = { title: "Fix it", summary: "s", files: [], acceptance: [] };
    const first = writeTryTasks(dir, [suggestion]);
    const second = writeTryTasks(dir, [suggestion]);
    expect(first[0]!.key).toBe("try-1-fix-it");
    expect(second[0]!.key).toBe("try-1-fix-it-2");
    expect(readdirSync(dir)).toHaveLength(2);
    expect(readFileSync(first[0]!.path, "utf8")).toContain("# Fix it");
    expect(existsSync(first[0]!.path)).toBe(true);
  });
});

describe("interactive-run classification", () => {
  test("a terminal outside CI and systemd services may run in the foreground", () => {
    expect(foregroundRunBlocker({ automated: false, tty: true })).toBeNull();
  });

  test("an automated environment never does, and no terminal means no run", () => {
    expect(foregroundRunBlocker({ automated: true, tty: true })).toContain("automated");
    expect(foregroundRunBlocker({ automated: false, tty: false })).toContain("terminal");
  });

  test("uses the licence check's own automation test", () => {
    const terminal = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/term.scope\n";
    const service = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/w.service\n";
    expect(isAutomatedEnvironment({ env: {}, pid: 1, cgroupContents: terminal })).toBe(false);
    expect(isAutomatedEnvironment({ env: { CI: "1" }, pid: 1, cgroupContents: terminal })).toBe(
      true,
    );
    expect(isAutomatedEnvironment({ env: {}, pid: 1, cgroupContents: service })).toBe(true);
  });
});

describe("closing message of the first run", () => {
  const tasksDirBefore = process.env.MARKDOWN_TASKS_DIR;
  afterEach(() => {
    if (tasksDirBefore === undefined) delete process.env.MARKDOWN_TASKS_DIR;
    else process.env.MARKDOWN_TASKS_DIR = tasksDirBefore;
  });

  /** A checkout on `main` with nothing but its first commit. */
  function checkout(): string {
    const cwd = tmp();
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "i"],
    ]) {
      expect(Bun.spawnSync(["git", ...args], { cwd }).exitCode).toBe(0);
    }
    return cwd;
  }

  /** Run the try step with a fake run that moves the file to In Progress, as the CLI does. */
  async function runTry(
    result: { code: number; outcome?: RunOutcomeHint },
    during: (cwd: string) => void = () => {},
  ) {
    const cwd = checkout();
    const tasksDir = tmp();
    delete process.env.MARKDOWN_TASKS_DIR;
    const lines: string[] = [];
    const questions: string[] = [];
    const run = {
      cwd,
      log: (message: string) => lines.push(message),
      prompt: async (question: string) => {
        questions.push(question);
        return question.includes("first?") ? "" : "n";
      },
      trial: { tasksDir },
      deps: {
        tryMode: {
          scan: async () => THREE,
          isAutomated: () => false,
          isTty: () => true,
          runForeground: async ({ taskPath }: { taskPath: string }) => {
            const file = readFileSync(taskPath, "utf8");
            writeFileSync(taskPath, file.replace("status: todo", "status: In Progress"));
            during(cwd);
            return result;
          },
        },
      },
    } as unknown as PromptRun;
    await tryStep(run);
    const first = readFileSync(run.trial!.tasks![0]!.path, "utf8");
    return {
      output: lines.join("\n"),
      question: questions.at(-1)!,
      status: /^status: (.+)$/m.exec(first)![1],
    };
  }

  test("delivered: names the pull request", async () => {
    const run = await runTry({
      code: 0,
      outcome: { status: "succeeded", prUrl: "https://github.com/o/r/pull/7" },
    });
    expect(run.output).toContain(
      "✅ The run finished. Pull request: https://github.com/o/r/pull/7",
    );
    expect(run.output).not.toContain("GITHUB_TOKEN");
    expect(run.status).toBe("In Progress");
    expect(run.question).toContain("Let the worker do the other 2");
  });

  test("pushed without a pull request: the GitHub client text only", async () => {
    const run = await runTry(
      {
        code: 0,
        outcome: {
          status: "failed",
          reason: "pushed but PR creation failed: no token",
          prFailureCode: "github_not_configured",
        },
      },
      (cwd) => {
        Bun.spawnSync(["git", "checkout", "-b", "feature/try-1"], { cwd });
        Bun.spawnSync(["git", "update-ref", "refs/remotes/origin/feature/try-1", "HEAD"], { cwd });
      },
    );
    expect(run.output).toContain("no GitHub token");
    expect(run.output).not.toContain("The run finished");
    expect(run.output).not.toContain("did not complete");
    expect(run.status).toBe("In Progress");
    expect(run.question).toContain("Let the worker do the other 2");
  });

  test("escalated with exit 0: says so and the task is todo again", async () => {
    const run = await runTry({
      code: 0,
      outcome: { status: "escalated", reason: "implementation incomplete; handed back" },
    });
    expect(run.output).toContain("did not complete: implementation incomplete; handed back");
    expect(run.output).toContain("Run the task again:");
    expect(run.output).not.toContain("The run finished");
    expect(run.output).not.toContain("GITHUB_TOKEN");
    expect(run.status).toBe("todo");
    expect(run.question).toContain("Let the worker do the 3 tasks");
  });

  test("exit 1: shows the agent's failure, not the GitHub hint", async () => {
    const run = await runTry({
      code: 1,
      outcome: { status: "failed", reason: "implement: Agent exited with code 1: Not logged in" },
    });
    expect(run.output).toContain("Not logged in");
    expect(run.output).toContain("--create-pr");
    expect(run.output).not.toContain("GITHUB_TOKEN");
    expect(run.status).toBe("todo");
    expect(run.question).toContain("Let the worker do the 3 tasks");
  });

  test("exit 1 without a recorded outcome falls back to the exit code", async () => {
    const run = await runTry({ code: 1 });
    expect(run.output).toContain("exit code 1");
    expect(run.output).not.toContain("GITHUB_TOKEN");
    expect(run.status).toBe("todo");
  });

  test("a failed push gets the push hint", async () => {
    const run = await runTry(
      { code: 0, outcome: { status: "escalated", reason: "publish: push failed: denied" } },
      (cwd) => {
        Bun.spawnSync(["git", "checkout", "-b", "feature/try-1"], { cwd });
      },
    );
    expect(run.output).toContain("git push -u origin feature/try-1");
    expect(run.status).toBe("todo");
  });

  test("uncommitted files keep the run's branch: both branches and the way back", async () => {
    const run = await runTry(
      { code: 0, outcome: { status: "escalated", reason: "stopped" } },
      (cwd) => {
        Bun.spawnSync(["git", "checkout", "-b", "feature/try-1"], { cwd });
        writeFileSync(join(cwd, "half-done.ts"), "x");
      },
    );
    expect(run.output).toContain("still on feature/try-1 (not main)");
    expect(run.output).toContain("git checkout main");
  });
});
