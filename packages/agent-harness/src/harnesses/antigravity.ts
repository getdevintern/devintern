/**
 * Antigravity CLI harness (Google).
 *
 * CLI: agy -p <prompt> [--dangerously-skip-permissions]
 *
 * Uses `agy -p` for non-interactive / headless scripting. The prompt is passed
 * explicitly via the `-p` flag so runners never rely on stdin alone (agy is
 * TUI-first when no prompt flag is present).
 *
 * Google retired consumer Gemini CLI (2026-06-18) in favor of Antigravity CLI.
 * DevIntern routes the legacy harness name `gemini` to this implementation.
 *
 * Modes: none. Antigravity has no plan/read-only enforcement for headless
 * (`-p`) runs — print mode auto-approves all tool calls including file
 * writes, and `--sandbox` only restricts shell commands. The interactive
 * `--mode plan` startup flag (v1.1.0) is not documented to hold under `-p`,
 * so mapping readonly to it would risk a silent no-op instead of real
 * enforcement. Constrained mode requests therefore fail closed; analysis
 * spawns fall back to the default unattended path. Unlike the retired Gemini
 * CLI's `--approval-mode=plan`, this is an upstream gap — revisit when
 * https://github.com/google-antigravity/antigravity-cli/issues/45 lands.
 *
 * @see https://antigravity.google/docs/cli/overview
 * @see https://antigravity.google/docs/cli/install
 * @see https://antigravity.google/docs/cli/gcli-migration
 */

import { classifyOwnMessages } from "../classify-limit.js";
import { effectiveSkipPermissions, assertModeSupported } from "../modes.js";
import type { AgentHarness, AgentRunOptions } from "../types.js";

/** The quota messages `agy` prints. */
const ANTIGRAVITY_LIMIT_MESSAGES = [
  /^(?:⚠\s*)?individual quota reached\./i,
  /^resource_exhausted\s*\(code 429\):\s*individual quota reached\./i,
] as const;

export class AntigravityHarness implements AgentHarness {
  readonly name = "antigravity";
  readonly displayName = "Antigravity CLI";
  /** Executable on PATH after install (`curl -fsSL https://antigravity.google/cli/install.sh | bash`). */
  readonly defaultPath = "agy";
  readonly classifyLimit = classifyOwnMessages(ANTIGRAVITY_LIMIT_MESSAGES);
  readonly promptFlag = "-p";
  /**
   * `--output-format json` (print mode, v1.1.8+) emits one JSON envelope with
   * status, response text, and usage metadata.
   */
  readonly supportsStructuredOutput = true;
  /**
   * Effort applies via the dedicated `--effort` flag (`low`, `medium`, or
   * `high` — exactly the shared `AgentEffort` union; added upstream in
   * v1.1.5 and documented for headless `-p` runs).
   */
  readonly supportsEffort = true;

  /**
   * Build `agy` CLI flags for headless (`-p`) execution.
   *
   * @param options - Supports `skipPermissions`
   *   (`--dangerously-skip-permissions`), `model` (`--model`, added upstream
   *   in v1.0.5; takes a model slug as listed by `agy models`), `effort`
   *   (`--effort`, v1.1.5+), `structuredOutput`, and `workingDir`.
   *   Max-turns has no `--max-turns` equivalent.
   * @returns Args excluding the prompt (runner supplies `-p` via {@link promptFlag}).
   */
  buildArgs(options: AgentRunOptions): string[] {
    assertModeSupported(this, options.mode);
    const args: string[] = [];

    if (effectiveSkipPermissions(options)) {
      // Official CLI override; confirmed for headless file edits / unattended runs.
      // Do not emit this when skipPermissions is false (fail closed for constrained use).
      args.push("--dangerously-skip-permissions");
    }

    if (options.model) {
      args.push("--model", options.model);
    }

    if (options.effort) {
      args.push("--effort", options.effort);
    }

    if (options.structuredOutput) {
      args.push("--output-format", "json");
    }

    // Antigravity does not currently support --max-turns.
    // If it adds support in the future, uncomment:
    // if (options.maxTurns !== undefined) {
    //   args.push("--max-turns", String(options.maxTurns));
    // }

    return args;
  }
}
