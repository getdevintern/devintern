/**
 * The prompt text of an `[[automations]]` entry: inline `prompt`, or the
 * file `prompt_file` names. Prompt files are read on every use, so an edit
 * applies to the next occurrence without a worker reload.
 */

import { readFileSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join } from "path";

import type { ReadinessCheck } from "../observability/readiness";
import type { AutomationConfig } from "./config";

/** Recommended home for prompt files, relative to the workspace home. */
export const AUTOMATION_PROMPTS_DIR = "prompts";

export type AutomationPromptResult = { ok: true; text: string } | { ok: false; problem: string };

type PromptSource = Pick<AutomationConfig, "prompt" | "promptFile">;

/**
 * Absolute path of a `prompt_file` value: `~` expands to the home directory,
 * and relative paths are taken from the workspace home (`~/.devintern`).
 */
export function resolveAutomationPromptPath(file: string, workspaceDir: string): string {
  if (file === "~") return homedir();
  if (file.startsWith("~/")) return join(homedir(), file.slice(2));
  return isAbsolute(file) ? file : join(workspaceDir, file);
}

/** Read an automation's prompt now; never throws. */
export function loadAutomationPrompt(
  automation: PromptSource,
  workspaceDir: string,
): AutomationPromptResult {
  if (automation.promptFile === undefined) {
    const text = automation.prompt ?? "";
    return text.trim() ? { ok: true, text } : { ok: false, problem: "the prompt is empty" };
  }
  const path = resolveAutomationPromptPath(automation.promptFile, workspaceDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, problem: `prompt_file ${path} does not exist` };
    if (code === "EISDIR") return { ok: false, problem: `prompt_file ${path} is a directory` };
    return {
      ok: false,
      problem: `prompt_file ${path} could not be read (${code ?? (error as Error).message})`,
    };
  }
  if (!text.trim()) return { ok: false, problem: `prompt_file ${path} is empty` };
  return { ok: true, text };
}

/**
 * The prompt for display (dashboard, CLI): the text, plus the file it came
 * from and why it could not be read. An unreadable file shows as an empty
 * prompt with `promptError` set.
 */
export function automationPromptView(
  automation: PromptSource,
  workspaceDir: string,
): { prompt: string; promptFile?: string; promptError?: string } {
  const loaded = loadAutomationPrompt(automation, workspaceDir);
  return {
    prompt: loaded.ok ? loaded.text : (automation.prompt ?? ""),
    ...(automation.promptFile === undefined ? {} : { promptFile: automation.promptFile }),
    ...(loaded.ok || automation.promptFile === undefined ? {} : { promptError: loaded.problem }),
  };
}

/** `worker doctor` rows: one failure per automation whose `prompt_file` cannot be used. */
export function automationPromptFileChecks(
  automations: readonly (PromptSource & Pick<AutomationConfig, "id" | "enabled">)[],
  workspaceDir: string,
): ReadinessCheck[] {
  const checks: ReadinessCheck[] = [];
  for (const automation of automations) {
    if (automation.promptFile === undefined) continue;
    const loaded = loadAutomationPrompt(automation, workspaceDir);
    if (loaded.ok) continue;
    checks.push({
      id: "automation-prompt",
      label: "Automation prompt",
      status: automation.enabled ? "fail" : "warn",
      detail: `${automation.id}: ${loaded.problem}`,
      hint:
        `Create the file, or point prompt_file for "${automation.id}" at an existing one ` +
        "(relative paths start at the workspace home)",
    });
  }
  return checks;
}
