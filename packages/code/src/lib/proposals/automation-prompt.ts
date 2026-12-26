/**
 * Proposals that replace an automation's `prompt_file`.
 *
 * The caller names an automation id, never a path: the file comes from
 * `workspace.toml`, and it must resolve, after following symlinks, to a file
 * under the workspace home's `prompts/` directory. That is checked when the
 * prompt is read, when a change is proposed, and again right before a person's
 * apply writes it, so nothing else in the workspace home (`workspace.toml`,
 * `.env`, `env/`) can be written this way. Inline prompts and prompt files
 * elsewhere can only be read ({@link readAutomationPrompt}).
 */

import { readFileSync, realpathSync, statSync } from "fs";
import { isAbsolute, join, relative, sep } from "path";

import { createTwoFilesPatch } from "diff";

import {
  AUTOMATION_PROMPTS_DIR,
  loadAutomationPrompt,
  resolveAutomationPromptPath,
} from "../automation/prompt";
import { acquireWorkspaceInitLock } from "../init/worker-init-fs";
import { writeFileAtomic } from "../utils/atomic-file";
import type { AutomationPromptProposalPayload, Proposal } from "../state/proposals";
import { loadWorkspaceConfig } from "../workspace/config";
import { workspaceConfigPath } from "../workspace/paths";
import type { ApplyStepResult } from "./apply-config";
import type { ProposalContext, ProposeOutcome } from "./propose";
import { hashWorkspaceText, readWorkspaceText, SecretMap } from "./workspace-text";

/** Largest prompt text a proposal may write. */
export const MAX_AUTOMATION_PROMPT_CHARS = 100_000;

/** An automation's prompt file as it is on disk now. */
export interface AutomationPromptFile {
  automationId: string;
  /** The file, relative to the workspace home (`prompts/<name>.md`). */
  path: string;
  /** Every automation reading this file, `automationId` included. */
  automationIds: string[];
  text: string;
  /** sha256 of `text`; a proposal must name it. */
  baseHash: string;
}

type ResolvedPrompt = ProposeOutcome<{ file: AutomationPromptFile; absolutePath: string }>;

function failed(error: string): { ok: false; errors: string[] } {
  return { ok: false, errors: [error] };
}

/** Config load errors can quote a line of workspace.toml, so secrets are hidden. */
function configError(configPath: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const current = readWorkspaceText(configPath);
  return current ? new SecretMap().learn(current.text).redactMessage(message) : message;
}

/** The symlink-free path of a `prompt_file` value, or null when it cannot be resolved. */
function realPromptPath(promptFile: string, workspaceDir: string): string | null {
  try {
    return realpathSync(resolveAutomationPromptPath(promptFile, workspaceDir));
  } catch {
    return null;
  }
}

/**
 * `realPath` relative to `<workspace>/prompts`, or null when it is not inside.
 * The root is not resolved past the workspace home: a `prompts` that is itself
 * a symlink would otherwise let any directory it points at be written.
 */
function pathInPromptsDir(realPath: string, workspaceDir: string): string | null {
  const root = join(realpathSync(workspaceDir), AUTOMATION_PROMPTS_DIR);
  const inside = relative(root, realPath);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return null;
  }
  return [AUTOMATION_PROMPTS_DIR, ...inside.split(sep)].join("/");
}

/** Find the automation's prompt file, check that it may be changed, and read it. */
function resolvePromptFile(workspaceDir: string, automationId: string): ResolvedPrompt {
  const configPath = workspaceConfigPath(workspaceDir);
  let automations;
  try {
    ({ automations } = loadWorkspaceConfig(configPath));
  } catch (error) {
    return failed(configError(configPath, error));
  }
  const automation = automations.find((item) => item.id === automationId);
  if (!automation) {
    const ids = automations.map((item) => item.id);
    return failed(
      `Unknown automation "${automationId}". Configured: ${ids.length > 0 ? ids.join(", ") : "(none)"}.`,
    );
  }
  if (automation.promptFile === undefined) {
    return failed(
      `Automation "${automationId}" has an inline prompt, not a prompt_file; change it through ` +
        "the workspace config (get_workspace_config, then propose_workspace_change).",
    );
  }
  const absolutePath = realPromptPath(automation.promptFile, workspaceDir);
  if (!absolutePath) {
    return failed(
      `The prompt_file of automation "${automationId}" (${automation.promptFile}) does not exist ` +
        "or cannot be resolved; a person has to create it first.",
    );
  }
  const path = pathInPromptsDir(absolutePath, workspaceDir);
  if (!path) {
    return failed(
      `The prompt_file of automation "${automationId}" (${automation.promptFile}) does not ` +
        `resolve to a file inside the workspace home's ${AUTOMATION_PROMPTS_DIR}/ directory, so ` +
        "it cannot be changed here; a person has to edit it.",
    );
  }
  let text: string;
  try {
    if (!statSync(absolutePath).isFile()) return failed(`${path} is not a regular file.`);
    text = readFileSync(absolutePath, "utf8");
  } catch (error) {
    return failed(`${path} could not be read: ${(error as Error).message}`);
  }
  const automationIds = automations
    .filter(
      (item) =>
        item.promptFile !== undefined &&
        realPromptPath(item.promptFile, workspaceDir) === absolutePath,
    )
    .map((item) => item.id);
  return {
    ok: true,
    absolutePath,
    file: { automationId, path, automationIds, text, baseHash: hashWorkspaceText(text) },
  };
}

/** A prompt a proposal cannot replace: inline, or in a file outside `prompts/`. */
export interface ReadOnlyAutomationPrompt {
  automationId: string;
  /** `prompt_file` as configured; absent for an inline prompt. */
  promptFile?: string;
  /** The prompt, with secrets known from `workspace.toml` hidden. */
  text: string;
  /** Why it cannot be changed through a prompt proposal, and what to do instead. */
  note: string;
}

/**
 * `get_automation_prompt`: the full prompt of any automation. A changeable
 * prompt file comes with its `baseHash`; any other prompt comes with a `note`.
 */
export function readAutomationPrompt(
  workspaceDir: string,
  automationId: string,
): ProposeOutcome<{ prompt: AutomationPromptFile | ReadOnlyAutomationPrompt }> {
  const resolved = readAutomationPromptFile(workspaceDir, automationId);
  if (resolved.ok) return { ok: true, prompt: resolved.file };
  const configPath = workspaceConfigPath(workspaceDir);
  let automation;
  try {
    automation = loadWorkspaceConfig(configPath).automations.find(
      (item) => item.id === automationId,
    );
  } catch {
    return resolved;
  }
  const loaded = automation && loadAutomationPrompt(automation, workspaceDir);
  if (!automation || !loaded?.ok) return resolved;
  const secrets = new SecretMap().learn(readWorkspaceText(configPath)?.text ?? "");
  return {
    ok: true,
    prompt: {
      automationId,
      ...(automation.promptFile === undefined ? {} : { promptFile: automation.promptFile }),
      text: secrets.redactMessage(loaded.text),
      note: resolved.errors.join("; "),
    },
  };
}

/** The current text of an automation's changeable prompt file, with its `baseHash`. */
export function readAutomationPromptFile(
  workspaceDir: string,
  automationId: string,
): ProposeOutcome<{ file: AutomationPromptFile }> {
  const resolved = resolvePromptFile(workspaceDir, automationId);
  return resolved.ok ? { ok: true, file: resolved.file } : resolved;
}

function promptDiff(path: string, before: string, after: string): string {
  return createTwoFilesPatch(path, path, before, after, undefined, undefined, { context: 3 });
}

/** `propose_automation_prompt_change`: validate, then store a pending prompt proposal. */
export function proposeAutomationPromptChange(
  ctx: ProposalContext,
  input: { automationId: string; text: string; baseHash: string; rationale?: string },
): ProposeOutcome<{ proposal: Proposal }> {
  if (!input.text.trim()) return failed("The prompt text must not be empty.");
  if (input.text.length > MAX_AUTOMATION_PROMPT_CHARS) {
    return failed(
      `The prompt text is too large (${input.text.length} chars; maximum ${MAX_AUTOMATION_PROMPT_CHARS}).`,
    );
  }
  const resolved = resolvePromptFile(ctx.workspaceDir, input.automationId);
  if (!resolved.ok) return resolved;
  const { file } = resolved;
  if (file.baseHash !== input.baseHash) {
    return failed(
      `${file.path} changed since it was read (baseHash does not match the file); ` +
        "call get_automation_prompt again and redo the edit on the current text.",
    );
  }
  if (file.text === input.text) {
    return failed(`The proposed text is identical to the current ${file.path}.`);
  }
  const proposal = ctx.store.create({
    kind: "automation_prompt",
    rationale: input.rationale,
    payload: {
      automationId: file.automationId,
      path: file.path,
      automationIds: file.automationIds,
      baseHash: file.baseHash,
      text: input.text,
      diff: promptDiff(file.path, file.text, input.text),
    },
  });
  return { ok: true, proposal };
}

function conflict(reason: string): ApplyStepResult {
  return {
    ok: false,
    conflict: true,
    error: `Conflict: ${reason} Discard it and ask for a new proposal against the current file.`,
  };
}

function writtenResult(file: AutomationPromptFile, summary: string): ApplyStepResult {
  return {
    ok: true,
    result: {
      summary,
      detail: { path: file.path, automationIds: file.automationIds },
    },
  };
}

/**
 * Write the proposed prompt atomically, when the automation still points at
 * the same file and that file still matches `baseHash`. No reload is needed:
 * the worker reads prompt files when each run starts.
 */
export function applyAutomationPromptProposal(
  workspaceDir: string,
  payload: AutomationPromptProposalPayload,
): ApplyStepResult {
  const lock = acquireWorkspaceInitLock(workspaceDir);
  if (!lock.ok) return { ok: false, error: lock.error };
  try {
    const resolved = resolvePromptFile(workspaceDir, payload.automationId);
    if (!resolved.ok) return { ok: false, error: resolved.errors.join("; ") };
    const { file, absolutePath } = resolved;
    if (file.path !== payload.path) {
      return conflict(
        `automation "${payload.automationId}" now reads ${file.path}, not ${payload.path}.`,
      );
    }
    // An earlier apply wrote it and was interrupted before recording that.
    if (file.text === payload.text) {
      return writtenResult(file, `${file.path} already holds this proposal; nothing was written.`);
    }
    if (file.baseHash !== payload.baseHash) {
      return conflict(`${file.path} changed since this proposal was made.`);
    }
    if (promptDiff(file.path, file.text, payload.text) !== payload.diff) {
      return {
        ok: false,
        error:
          "The stored proposal no longer matches the diff it was proposed with, so it was not " +
          "applied. Discard it and ask for a new proposal.",
      };
    }
    writeFileAtomic(absolutePath, payload.text);
    return writtenResult(
      file,
      `${file.path} written; the next run of ${file.automationIds.join(", ")} uses it.`,
    );
  } finally {
    lock.release();
  }
}
