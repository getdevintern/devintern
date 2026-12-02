import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";

import { AutomationAcquirer } from "../src/lib/automation/acquirer";
import type { AutomationConfig } from "../src/lib/automation/config";
import { parseAutomationEntries } from "../src/lib/automation/config";
import {
  automationPromptFileChecks,
  automationPromptView,
  loadAutomationPrompt,
  resolveAutomationPromptPath,
} from "../src/lib/automation/prompt";
import { parseToml } from "../src/lib/workspace/toml";

function parse(text: string) {
  return parseAutomationEntries(parseToml(text).automations, { sourceLabel: "test" });
}

const ENTRY = 'id = "nightly"\nenabled = true\ninterval = "1d"\n';

describe("[[automations]] prompt_file", () => {
  test("accepts prompt_file instead of an inline prompt", () => {
    const result = parse(`[[automations]]\n${ENTRY}prompt_file = "prompts/nightly.md"\n`);
    expect(result.errors).toEqual([]);
    expect(result.automations[0]?.promptFile).toBe("prompts/nightly.md");
    expect(result.automations[0]?.prompt).toBeUndefined();
  });

  test("keeps inline prompts working", () => {
    const result = parse(`[[automations]]\n${ENTRY}prompt = "Do it."\n`);
    expect(result.errors).toEqual([]);
    expect(result.automations[0]?.prompt).toBe("Do it.");
    expect(result.automations[0]?.promptFile).toBeUndefined();
  });

  test("rejects both prompt and prompt_file", () => {
    const result = parse(`[[automations]]\n${ENTRY}prompt = "x"\nprompt_file = "p.md"\n`);
    expect(result.errors).toEqual(["[[automations]][0]: set only one of prompt and prompt_file."]);
    expect(result.automations).toEqual([]);
  });

  test("requires one of them", () => {
    const result = parse(`[[automations]]\n${ENTRY}`);
    expect(result.errors.join("\n")).toContain("prompt is required (or set prompt_file");
  });

  test("rejects an empty prompt_file", () => {
    const result = parse(`[[automations]]\n${ENTRY}prompt_file = " "\n`);
    expect(result.errors.join("\n")).toContain("prompt_file must be a non-empty string");
  });
});

describe("loadAutomationPrompt", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "prompt-file-"));
    mkdirSync(join(workspaceDir, "prompts"));
  });
  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

  test("resolves relative paths from the workspace home and expands ~", () => {
    expect(resolveAutomationPromptPath("prompts/a.md", "/ws")).toBe("/ws/prompts/a.md");
    expect(resolveAutomationPromptPath("/abs/a.md", "/ws")).toBe("/abs/a.md");
    expect(resolveAutomationPromptPath("~/a.md", "/ws")).toBe(join(homedir(), "a.md"));
  });

  test("reads the file on every call", () => {
    const path = join(workspaceDir, "prompts", "a.md");
    writeFileSync(path, "First.\n");
    const source = { promptFile: "prompts/a.md" };
    expect(loadAutomationPrompt(source, workspaceDir)).toEqual({ ok: true, text: "First.\n" });
    writeFileSync(path, "Second.\n");
    expect(loadAutomationPrompt(source, workspaceDir)).toEqual({ ok: true, text: "Second.\n" });
  });

  test("reports missing, empty, and directory files", () => {
    writeFileSync(join(workspaceDir, "prompts", "empty.md"), "  \n");
    const problem = (promptFile: string) => {
      const loaded = loadAutomationPrompt({ promptFile }, workspaceDir);
      return loaded.ok ? "" : loaded.problem;
    };
    expect(problem("prompts/missing.md")).toContain("does not exist");
    expect(problem("prompts/empty.md")).toContain("is empty");
    expect(problem("prompts")).toContain("is a directory");
  });

  test("returns inline prompts unchanged", () => {
    expect(loadAutomationPrompt({ prompt: "Inline." }, workspaceDir)).toEqual({
      ok: true,
      text: "Inline.",
    });
  });

  test("the display view carries the file and its problem", () => {
    expect(automationPromptView({ promptFile: "prompts/missing.md" }, workspaceDir)).toEqual({
      prompt: "",
      promptFile: "prompts/missing.md",
      promptError: expect.stringContaining("does not exist"),
    });
    expect(automationPromptView({ prompt: "Inline." }, workspaceDir)).toEqual({
      prompt: "Inline.",
    });
  });

  test("doctor fails enabled entries and warns for disabled ones", () => {
    writeFileSync(join(workspaceDir, "prompts", "ok.md"), "Fine.\n");
    const checks = automationPromptFileChecks(
      [
        { id: "ok", enabled: true, promptFile: "prompts/ok.md" },
        { id: "inline", enabled: true, prompt: "x" },
        { id: "gone", enabled: true, promptFile: "prompts/gone.md" },
        { id: "off", enabled: false, promptFile: "prompts/off.md" },
      ],
      workspaceDir,
    );
    expect(checks.map((check) => [check.status, check.detail?.split(":")[0]])).toEqual([
      ["fail", "gone"],
      ["warn", "off"],
    ]);
  });
});

describe("AutomationAcquirer with prompt_file", () => {
  let workspaceDir: string;
  let dbPath: string;
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "prompt-file-acq-"));
    mkdirSync(join(workspaceDir, "prompts"));
    dbPath = join(workspaceDir, "state.db");
  });
  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

  const automation: AutomationConfig = {
    id: "nightly",
    enabled: true,
    promptFile: "prompts/nightly.md",
    interval: "1d",
    intervalMs: 86_400_000,
  };

  function makeAcquirer(spawned: AutomationConfig[]) {
    return new AutomationAcquirer({
      automations: [automation],
      dbPath,
      workspaceDir,
      now: () => 0,
      setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      resolveContext: async () => ({ cwd: workspaceDir, env: {}, release: () => {} }),
      spawnManualRun: (target) => {
        spawned.push(target);
        return { completion: Promise.resolve(true), terminate() {} };
      },
    });
  }

  test("a run gets the file's current text inline", async () => {
    writeFileSync(join(workspaceDir, "prompts", "nightly.md"), "Edited text.\n");
    const spawned: AutomationConfig[] = [];
    const acquirer = makeAcquirer(spawned);
    await acquirer.start();
    try {
      expect(await acquirer.triggerManual("nightly")).toEqual({ ok: true });
      expect(spawned[0]?.prompt).toBe("Edited text.\n");
      expect(spawned[0]?.promptFile).toBeUndefined();
      expect(acquirer.listSchedules()[0]).toMatchObject({
        prompt: "Edited text.\n",
        promptFile: "prompts/nightly.md",
      });
    } finally {
      await acquirer.stop();
    }
  });

  test("a missing file refuses the run with the reason", async () => {
    const spawned: AutomationConfig[] = [];
    const acquirer = makeAcquirer(spawned);
    await acquirer.start();
    try {
      const outcome = await acquirer.triggerManual("nightly");
      expect(outcome.ok).toBe(false);
      expect(outcome.ok ? "" : outcome.reason).toContain("does not exist");
      expect(spawned).toEqual([]);
    } finally {
      await acquirer.stop();
    }
  });
});
