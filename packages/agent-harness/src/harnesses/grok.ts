/**
 * Grok Build (xAI) harness.
 *
 * CLI: grok -p <prompt> [--always-approve] [-m <model>] [--cwd <dir>] [--no-auto-update]
 *
 * Uses `grok -p` (headless / single-prompt mode) for non-interactive scripting.
 * Product name is "Grok Build"; the executable on PATH is `grok`.
 *
 * Modes:
 * - plan / readonly → `--permission-mode plan` (explore + plan; no source edits)
 * - Never combine with `--always-approve` in constrained modes.
 *
 * Constrained-mode caveat (verified on grok 0.2.93, 2026-07): plan mode blocks
 * file writes silently — the headless run still exits 0 and the model may even
 * claim the write succeeded, so never trust the transcript over the filesystem.
 * Shell availability under plan mode is undocumented; assume a reduced toolset
 * and use these modes only for read-and-emit-JSON analysis.
 *
 * Do NOT try to re-enable web tools in plan mode via `--allow`: verified on
 * 0.2.93 (2026-07) that a `web_fetch` attempt under `--permission-mode plan`
 * makes the headless run return empty stdout with exit 0 — even with
 * `--allow web_fetch` — while the same fetch works under `--always-approve`.
 * `options.allowedTools` is therefore intentionally ignored here.
 *
 * @see https://docs.x.ai/build/cli/headless-scripting
 * @see https://x.ai/cli
 */

import { classifyOwnMessages } from "../classify-limit.js";
import { effectiveSkipPermissions, isConstrainedMode, assertModeSupported } from "../modes.js";
import { grokTaskEvents } from "../task-events/grok.js";
import type { AgentHarness, AgentRunOptions } from "../types.js";

/** The limit messages Grok Build's headless mode prints. */
const GROK_LIMIT_MESSAGES = [
  /^you(?:'|’)ve hit the rate limit for your plan\./i,
  /^you(?:'|’)ve hit your team(?:'|’)s api rate limit\./i,
  /^you(?:'|’)ve reached your free grok build usage limit\b/i,
  /^resource-exhausted:\s+too many requests for team\b/i,
  // Paid-balance exhaustion, on its own or inside the `Internal error` JSON object.
  /(?:^|:\s*")(?:api error \(status 402 payment required\):\s*)?grok build usage balance exhausted\b/i,
] as const;

export class GrokHarness implements AgentHarness {
  readonly name = "grok";
  readonly displayName = "Grok Build";
  readonly defaultPath = "grok";
  readonly promptFlag = "-p";
  readonly classifyLimit = classifyOwnMessages(GROK_LIMIT_MESSAGES);
  readonly supportedModes = ["plan", "readonly"] as const;
  /** `--output-format json` emits one JSON object (text, stopReason, session, usage). */
  readonly supportsStructuredOutput = true;
  /**
   * Effort applies via the dedicated `--effort` flag (alias
   * `--reasoning-effort`; canonical levels include low/medium/high, works in
   * TUI and headless mode).
   */
  readonly supportsEffort = true;
  /** Model and tokens come from the usage file the CLI writes for the run; its output stays as it is. */
  readonly taskEvents = grokTaskEvents;

  /**
   * Build `grok` CLI flags for headless (`-p`) execution.
   *
   * @param options - Supports `mode`, `skipPermissions` (`--always-approve`),
   *   `model` (`-m`), `effort` (`--effort`), `structuredOutput`, and
   *   `workingDir` (`--cwd`).
   * @returns Args excluding the prompt (runner supplies `-p` via {@link promptFlag}).
   */
  buildArgs(options: AgentRunOptions): string[] {
    assertModeSupported(this, options.mode);
    // Skip background update checks in automated / CI runs.
    const args: string[] = ["--no-auto-update"];

    if (isConstrainedMode(options.mode)) {
      args.push("--permission-mode", "plan");
    } else if (effectiveSkipPermissions(options)) {
      args.push("--always-approve");
    }

    if (options.model) {
      args.push("-m", options.model);
    }

    if (options.effort) {
      args.push("--effort", options.effort);
    }

    if (options.workingDir) {
      args.push("--cwd", options.workingDir);
    }

    if (options.structuredOutput) {
      args.push("--output-format", "json");
    }

    // Grok Build does not currently support --max-turns.
    // If it adds support in the future, uncomment the following:
    // if (options.maxTurns !== undefined) {
    //   args.push("--max-turns", String(options.maxTurns));
    // }

    return args;
  }
}
