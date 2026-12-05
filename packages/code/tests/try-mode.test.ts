import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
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
