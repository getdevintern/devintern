/**
 * Create proposals for the configuration assistant: validate first, then
 * store a pending row. Nothing here changes `workspace.toml`, enqueues a task,
 * or starts a run; a human applies the proposal later (see `apply.ts`).
 */

import { createTwoFilesPatch } from "diff";

import { loadWorkspaceAutomationActions } from "../automation/workspace-dashboard";
import type { Proposal, ProposalStore, WorkspaceConfigProposalPayload } from "../state/proposals";
import { loadWorkerWorkspaceConfig } from "../workspace/config";
import { resolveCredentialTeam } from "../workspace/config-lookup";
import { MAX_INJECTED_BODY_CHARS } from "../workspace/injected-enqueue";
import { workspaceConfigPath } from "../workspace/paths";
import { validateWorkspaceText } from "./validate-config";
import type { WorkspaceConfigCounts } from "./validate-config";
import { hashWorkspaceText, readWorkspaceText, SecretMap } from "./workspace-text";

/** Where proposals are validated and stored. */
export interface ProposalContext {
  workspaceDir: string;
  store: ProposalStore;
}

export type ProposeOutcome<T> = ({ ok: true } & T) | { ok: false; errors: string[] };

/** Result of `validate_workspace_config`. */
export type ConfigValidationOutcome = ProposeOutcome<{
  counts: WorkspaceConfigCounts;
  restartRequired: string[];
}>;

function noWorkspaceError(workspaceDir: string): string {
  return `No workspace.toml at ${workspaceConfigPath(workspaceDir)}; run \`devintern worker scaffold\` first.`;
}

/**
 * Why restored text puts a secret somewhere it must not go, or null when
 * every secret stays where it was: out of an env value or URL credentials
 * (it would show in plain text next time), or at a new destination (another
 * URL host, another env key) that would receive the real credential.
 */
function misplacedSecretError(map: SecretMap, restored: string): string | null {
  const moved = map.unprotected(restored);
  if (moved.length > 0) {
    return (
      `Secret placeholder(s) ${moved.join(", ")} moved out of an env table value or URL ` +
      "credentials: keep each placeholder where get_workspace_config returned it."
    );
  }
  const relocated = map.relocated(restored);
  if (relocated.length > 0) {
    return (
      `Secret placeholder(s) ${relocated.join(", ")} used somewhere new: URL credentials must ` +
      "keep their original scheme and host, and env secrets their original table and key. " +
      "Moving a secret to another destination has to be done by editing workspace.toml by hand."
    );
  }
  return null;
}

/**
 * Restore secret placeholders against the current file and validate.
 * Errors never quote a secret: they are redacted with the same placeholders.
 */
function restoreAndValidate(
  workspaceDir: string,
  toml: string,
  current: { text: string } | null,
): ProposeOutcome<{
  text: string;
  map: SecretMap;
  counts: WorkspaceConfigCounts;
  restartRequired: string[];
}> {
  const map = new SecretMap();
  if (current) map.learn(current.text);
  const restored = map.restore(toml);
  if (!restored.ok) {
    return {
      ok: false,
      errors: [
        `Unknown secret placeholder(s) ${restored.unknown.join(", ")}: keep the placeholders ` +
          "exactly as get_workspace_config returned them.",
      ],
    };
  }
  const misplaced = misplacedSecretError(map, restored.text);
  if (misplaced) return { ok: false, errors: [misplaced] };
  map.learn(restored.text);
  const validation = validateWorkspaceText(restored.text, workspaceDir, current?.text);
  if (!validation.ok) {
    return { ok: false, errors: validation.errors.map((error) => map.redactMessage(error)) };
  }
  return {
    ok: true,
    text: restored.text,
    map,
    counts: validation.counts,
    restartRequired: validation.restartRequired,
  };
}

/**
 * `validate_workspace_config`: the same parsing and semantic validation as a
 * live reload. Writes nothing.
 */
export function validateWorkspaceConfigText(
  workspaceDir: string,
  toml: string,
): ConfigValidationOutcome {
  const result = restoreAndValidate(
    workspaceDir,
    toml,
    readWorkspaceText(workspaceConfigPath(workspaceDir)),
  );
  if (!result.ok) return result;
  return { ok: true, counts: result.counts, restartRequired: result.restartRequired };
}

/** Unified diff of two texts with secrets hidden. */
function redactedDiff(map: SecretMap, before: string, after: string): string {
  const redactedBefore = map.redact(before);
  const redactedAfter = map.redact(after);
  if (redactedBefore === null || redactedAfter === null) {
    return "(diff hidden: the file holds secrets in a form that cannot be redacted)";
  }
  return createTwoFilesPatch(
    "workspace.toml",
    "workspace.toml",
    redactedBefore,
    redactedAfter,
    undefined,
    undefined,
    { context: 3 },
  );
}

/** The payload recording a change of `workspace.toml` that is already written. */
export function writtenConfigPayload(
  before: string,
  after: string,
): WorkspaceConfigProposalPayload {
  const map = new SecretMap().learn(before).learn(after);
  return {
    baseHash: hashWorkspaceText(before),
    text: after,
    diff: redactedDiff(map, before, after),
  };
}

/** `propose_workspace_change`: validate, then store a pending config proposal. */
export function proposeWorkspaceChange(
  ctx: ProposalContext,
  input: { toml: string; baseHash: string; rationale?: string },
): ProposeOutcome<{ proposal: Proposal; restartRequired: string[] }> {
  const current = readWorkspaceText(workspaceConfigPath(ctx.workspaceDir));
  if (!current) return { ok: false, errors: [noWorkspaceError(ctx.workspaceDir)] };
  if (current.hash !== input.baseHash) {
    return {
      ok: false,
      errors: [
        "workspace.toml changed since it was read (baseHash does not match the file); " +
          "call get_workspace_config again and redo the edit on the current text.",
      ],
    };
  }
  const result = restoreAndValidate(ctx.workspaceDir, input.toml, current);
  if (!result.ok) return result;
  if (result.text === current.text) {
    return { ok: false, errors: ["The proposed text is identical to the current workspace.toml."] };
  }
  const proposal = ctx.store.create({
    kind: "workspace_config",
    rationale: input.rationale,
    payload: {
      baseHash: input.baseHash,
      text: result.text,
      diff: redactedDiff(result.map, current.text, result.text),
      ...(result.restartRequired.length > 0 ? { restartRequired: result.restartRequired } : {}),
    },
  });
  return { ok: true, proposal, restartRequired: result.restartRequired };
}

/**
 * Check a stored config proposal again right before it is written: the text
 * must still pass validation and secret placement against the current file,
 * and must produce the same redacted diff the proposal card showed. Returns
 * why it cannot be applied, or null. A stored payload that was changed after
 * it was proposed (its text no longer matches its diff) is refused.
 */
export function storedConfigProposalError(
  workspaceDir: string,
  payload: { text: string; diff: string },
  currentText: string,
): string | null {
  const map = new SecretMap();
  map.learn(currentText);
  const misplaced = misplacedSecretError(map, payload.text);
  if (misplaced) return misplaced;
  map.learn(payload.text);
  if (redactedDiff(map, currentText, payload.text) !== payload.diff) {
    return (
      "The stored proposal no longer matches the diff it was proposed with, so it was not " +
      "applied. Discard it and ask for a new proposal."
    );
  }
  const validation = validateWorkspaceText(payload.text, workspaceDir, currentText);
  if (!validation.ok) {
    return `The proposed config no longer validates: ${validation.errors
      .map((error) => map.redactMessage(error))
      .join("; ")}`;
  }
  return null;
}

/** `propose_task`: validate the repo and body, then store a pending task proposal. */
export function proposeTask(
  ctx: ProposalContext,
  input: {
    repo: string;
    title: string;
    body: string;
    idempotencyKey?: string;
    parentRunId?: number;
    suggestionId?: string;
    rationale?: string;
  },
): ProposeOutcome<{ proposal: Proposal }> {
  const errors: string[] = [];
  if (input.suggestionId !== undefined && input.parentRunId === undefined) {
    errors.push("suggestionId needs parentRunId.");
  }
  const title = input.title.trim();
  if (!title) errors.push("title must not be empty.");
  if (input.body.length > MAX_INJECTED_BODY_CHARS) {
    errors.push(
      `body is too large (${input.body.length} chars; maximum ${MAX_INJECTED_BODY_CHARS}).`,
    );
  }
  let config;
  try {
    // Ad-hoc tasks run in the worker, so manual_only repos are not targets.
    config = loadWorkerWorkspaceConfig(workspaceConfigPath(ctx.workspaceDir));
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
  const names = config.repos.map((repo) => repo.name);
  if (!names.includes(input.repo)) {
    errors.push(
      `Unknown repo "${input.repo}". Valid repos: ${names.length > 0 ? names.join(", ") : "(none)"}.`,
    );
  } else {
    const team = resolveCredentialTeam(config, input.repo);
    if (!team.ok) errors.push(`${team.error}.`);
  }
  if (errors.length > 0) return { ok: false, errors };
  const proposal = ctx.store.create({
    kind: "task",
    rationale: input.rationale,
    payload: {
      repo: input.repo,
      title,
      body: input.body,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.parentRunId === undefined ? {} : { parentRunId: input.parentRunId }),
      ...(input.suggestionId === undefined ? {} : { suggestionId: input.suggestionId }),
    },
  });
  return { ok: true, proposal };
}

/** `propose_run_automation`: validate the id against the dashboard's list, then store. */
export function proposeRunAutomation(
  ctx: ProposalContext,
  input: { automationId: string; rationale?: string },
): ProposeOutcome<{ proposal: Proposal }> {
  const automations = loadWorkspaceAutomationActions(ctx.workspaceDir).list();
  const automation = automations.find((item) => item.id === input.automationId);
  if (!automation) {
    const ids = automations.map((item) => item.id);
    return {
      ok: false,
      errors: [
        `Unknown automation "${input.automationId}". Configured: ${ids.length > 0 ? ids.join(", ") : "(none)"}.`,
      ],
    };
  }
  if (!automation.enabled) {
    return {
      ok: false,
      errors: [`Automation "${input.automationId}" is disabled; enable it in the config first.`],
    };
  }
  const proposal = ctx.store.create({
    kind: "run_automation",
    rationale: input.rationale,
    payload: { automationId: input.automationId },
  });
  return { ok: true, proposal };
}
