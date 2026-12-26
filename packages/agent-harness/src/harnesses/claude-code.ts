/**
 * Claude Code harness.
 *
 * CLI: claude -p <prompt> [--dangerously-skip-permissions] [--model <model>] [--effort <level>] [--max-turns N]
 *
 * `-p` takes the prompt as its value (non-interactive / print mode).
 *
 * Modes:
 * - plan / readonly → `--permission-mode plan` (reads only; plan-focused)
 * - Never combine with `--dangerously-skip-permissions` (that would override plan).
 *
 * Constrained-mode caveats (verified live in `-p` mode, 2026-07): plan mode
 * auto-approves file reads, grep/glob, and read-only bash commands; writes
 * and non-annotated MCP tools need allow rules, and in print mode a denied
 * tool aborts the run rather than prompting. We therefore emit
 * `--allowedTools WebFetch,WebSearch` in constrained modes — web reads don't
 * mutate the workspace, and tasks often reference external docs (verified:
 * plan mode + this allowlist fetches successfully headless). MCP servers the
 * user enabled can be granted via `options.allowedTools`
 * (e.g. `mcp__notion`); see the caution on that option about write tools.
 *
 * Assistant features (opt-in; worker runs without them keep the args above):
 * - `streamEvents` → `--output-format stream-json --verbose
 *   --include-partial-messages` (stream-json requires `--verbose` in print
 *   mode); parsed by `stream-parsers/claude-stream-json.ts`.
 * - `resumeSessionId` → `--resume <id>`; `newSessionId` → `--session-id <uuid>`.
 * - `mcpServers` → `--mcp-config <temp file> --strict-mcp-config`, so only
 *   the injected servers load (not the user's own MCP config).
 *
 * Readonly + injected MCP servers (verified live with Claude Code 2.1.334,
 * 2026-12): plan mode is NOT used here, because it refuses MCP tools that
 * lack a `readOnlyHint` annotation even when they are in `--allowedTools`
 * ("Cannot call … while in plan mode"). Instead the run gets
 * `--permission-mode dontAsk --tools "" --allowedTools <allowedTools>`:
 * `--tools ""` removes every built-in tool (no Read/Edit/Write/Bash/Web*),
 * `--strict-mcp-config` limits MCP servers to the injected ones, and
 * `dontAsk` denies any tool not matched by `--allowedTools` (verified: a
 * tool from a second injected server outside `mcp__devintern__*` is denied,
 * an allowed one runs, no file is written).
 *
 * Per-server tool allow-lists (`McpServerConfig.allowedTools`) become
 * `--allowedTools mcp__<server>__<tool>` rules (`mcp__<server>` for `"all"`).
 * An unattended run (`--dangerously-skip-permissions`) would ignore them, so
 * when any server lists tools the run uses `--permission-mode dontAsk`
 * instead, with the built-in tools pre-approved: every MCP tool outside the
 * rules, including the user's own MCP servers, is then denied. Servers that
 * allow `"all"` keep the unattended mode. `keepUserMcpServers` drops
 * `--strict-mcp-config` so the user's servers still load.
 *
 * Known limit of that `dontAsk` swap (verified with Claude Code 2.1.358,
 * 2026-12): writes to Claude Code's protected paths (`.claude/`, `.git/`,
 * `.husky/`, `lefthook.yml`, ...) are denied, though bypass mode allows them.
 * This covers Write/Edit and the shell writes the CLI recognizes (redirects,
 * `tee`, `cp`, `mkdir`, `sed -i`); git commands and scripts that write the
 * file themselves still run. Nothing opens these paths in `dontAsk`: not
 * `Edit(.claude/**)` rules (`--allowedTools` or `--settings`), `--add-dir`, a
 * `PreToolUse` hook returning "allow" (runs, ignored) or a
 * `PermissionRequest` hook (never fires). Allowing `"all"` on every server
 * keeps bypass mode and the old behavior.
 *
 * @see https://docs.anthropic.com/en/docs/claude-code/cli
 * @see https://code.claude.com/docs/en/permission-modes
 */

import { randomUUID } from "crypto";
import { classifyEventHarnessLimit } from "../classify-limit.js";
import { classifyClaudeProviderBlock } from "../provider-block.js";
import { claudeTaskEvents } from "../task-events/claude-code.js";
import { effectiveSkipPermissions, isConstrainedMode, assertModeSupported } from "../modes.js";
import { createClaudeStreamParser } from "../stream-parsers/claude-stream-json.js";
import type {
  AgentHarness,
  AgentRunOptions,
  AgentSessionResume,
  AgentStreamLineParser,
  AgentStreamParserSink,
  HarnessBuildContext,
  HarnessProbe,
  McpServerConfig,
} from "../types.js";

/**
 * Built-in tools an unattended run keeps when `dontAsk` replaces
 * `--dangerously-skip-permissions` (read-only tools need no rule). This is a
 * fixed snapshot of Claude Code's tool names; a tool added by a newer CLI is
 * denied in these runs until it is listed here. Unknown names are harmless.
 */
const UNATTENDED_BUILTIN_TOOLS = [
  "Bash",
  "BashOutput",
  "KillShell",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "NotebookRead",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskGet",
  "TaskList",
  "TaskOutput",
  "TaskStop",
  "Skill",
];

/** `--allowedTools` rules for the injected servers' allow-lists. */
function mcpAllowRules(servers: Readonly<Record<string, McpServerConfig>> | undefined): string[] {
  const rules: string[] = [];
  for (const [name, server] of Object.entries(servers ?? {})) {
    if (server.allowedTools === "all") {
      rules.push(`mcp__${name}`);
    } else if (server.allowedTools) {
      rules.push(...server.allowedTools.map((tool) => `mcp__${name}__${tool}`));
    }
  }
  return rules;
}

/** Whether some injected server lists tools, so the run must deny the rest. */
function restrictsMcpTools(
  servers: Readonly<Record<string, McpServerConfig>> | undefined,
): boolean {
  return Object.values(servers ?? {}).some(
    (server) => server.allowedTools !== undefined && server.allowedTools !== "all",
  );
}

/**
 * Permission args for constrained runs with injected MCP servers; see the
 * module comment for why this replaces plan mode.
 */
function injectedMcpReadonlyArgs(allowedTools: readonly string[] | undefined): string[] {
  const args = ["--permission-mode", "dontAsk", "--tools", ""];
  if (allowedTools && allowedTools.length > 0) {
    args.push("--allowedTools", allowedTools.join(","));
  }
  return args;
}

/** Args for the opt-in assistant features (stream events, resume, MCP config). */
function assistantArgs(options: AgentRunOptions, context: HarnessBuildContext): string[] {
  const args: string[] = [];
  if (options.streamEvents) {
    args.push("--output-format", "stream-json", "--verbose", "--include-partial-messages");
  }
  if (options.resumeSessionId !== undefined) {
    args.push("--resume", options.resumeSessionId);
  } else if (options.newSessionId !== undefined) {
    args.push("--session-id", options.newSessionId);
  }
  if (options.mcpServers) {
    if (!context.mcpConfigPath) {
      throw new Error(
        "Claude Code mcpServers need a config file; build the invocation with buildHarnessInvocation.",
      );
    }
    args.push("--mcp-config", context.mcpConfigPath);
    if (!options.keepUserMcpServers) {
      args.push("--strict-mcp-config");
    }
  }
  return args;
}

export class ClaudeCodeHarness implements AgentHarness {
  readonly name = "claude-code";
  readonly displayName = "Claude Code";
  readonly defaultPath = "claude";
  readonly promptFlag = "-p";
  readonly supportedModes = ["plan", "readonly"] as const;
  readonly supportsMaxTurns = true;
  /** Print mode accepts `--output-format json` (single JSON envelope, result in `result`). */
  readonly supportsStructuredOutput = true;
  /**
   * Effort applies via the dedicated `--effort` flag (session-scoped;
   * accepted levels include low/medium/high — extra levels like `xhigh` are
   * clamped per model, so the shared `AgentEffort` union is always valid).
   */
  readonly supportsEffort = true;
  readonly supportsStreamEvents = true;
  readonly taskEvents = claudeTaskEvents;
  readonly classifyLimit = classifyEventHarnessLimit;
  readonly classifyProviderBlock = classifyClaudeProviderBlock;
  readonly supportsResume = true;
  /**
   * Print mode does not report its session id, so the caller picks it.
   * Sessions are stored per working directory; `--resume` from another one
   * prints the same "No conversation found" error as an expired session.
   */
  readonly sessionResume: AgentSessionResume = {
    createSessionId: () => randomUUID(),
    isSessionMissing: ({ stdout, stderr }, sessionId) =>
      `${stdout}\n${stderr}`.includes(`No conversation found with session ID: ${sessionId}`),
  };
  readonly supportsMcpConfig = true;
  /** Allow-lists render as `--allowedTools` rules; see the module comment. */
  readonly supportsMcpToolAllowList = true;
  /** See the module comment: dontAsk + `--tools ""` + strict MCP config. */
  readonly readonlyModeAllowsInjectedMcpTools = true;

  createStreamParser(sink: AgentStreamParserSink): AgentStreamLineParser {
    return createClaudeStreamParser(sink);
  }

  /** `--mcp-config` file shape: `{ "mcpServers": { name: { type, command, args, env } } }`. */
  renderMcpConfigFile(servers: Readonly<Record<string, McpServerConfig>>): string {
    const mcpServers: Record<string, McpServerConfig & { type: "stdio" }> = {};
    for (const [name, server] of Object.entries(servers)) {
      // Only what the CLI reads: the allow-list is applied through CLI flags.
      mcpServers[name] = {
        type: "stdio",
        command: server.command,
        args: server.args,
        ...(server.env ? { env: server.env } : {}),
      };
    }
    return JSON.stringify({ mcpServers }, null, 2);
  }

  /**
   * Build `claude` CLI flags for non-interactive (`-p`) execution.
   *
   * @param options - Supports `mode`, `skipPermissions`, `model`, `effort`,
   *   `maxTurns`, `structuredOutput`, `streamEvents`, `resumeSessionId` and
   *   `mcpServers`.
   * @param _probe - Unused; Claude Code flags are not version-dependent.
   * @param context - Carries the MCP config file path when `mcpServers` is set.
   * @returns Args excluding the prompt (runner supplies `-p` via {@link promptFlag}).
   */
  buildArgs(
    options: AgentRunOptions,
    _probe?: HarnessProbe,
    context: HarnessBuildContext = {},
  ): string[] {
    assertModeSupported(this, options.mode);
    const args: string[] = [];

    const mcpRules = mcpAllowRules(options.mcpServers);
    if (isConstrainedMode(options.mode) && options.mcpServers) {
      args.push(...injectedMcpReadonlyArgs([...(options.allowedTools ?? []), ...mcpRules]));
    } else if (isConstrainedMode(options.mode)) {
      // Claude's plan permission mode is read-only for source edits.
      args.push("--permission-mode", "plan");
      // Web reads don't mutate the workspace; keep them available so plan
      // mode doesn't lose access to docs linked from task descriptions.
      const allowed = ["WebFetch", "WebSearch", ...(options.allowedTools ?? [])];
      args.push("--allowedTools", allowed.join(","));
    } else if (effectiveSkipPermissions(options) && restrictsMcpTools(options.mcpServers)) {
      // Bypass mode would ignore the allow rules; dontAsk denies the rest.
      const allowed = [...UNATTENDED_BUILTIN_TOOLS, ...(options.allowedTools ?? []), ...mcpRules];
      args.push("--permission-mode", "dontAsk", "--allowedTools", allowed.join(","));
    } else if (effectiveSkipPermissions(options)) {
      args.push("--dangerously-skip-permissions");
    }

    if (options.disallowedTools && options.disallowedTools.length > 0) {
      args.push("--disallowedTools", options.disallowedTools.join(","));
    }

    if (options.model) {
      args.push("--model", options.model);
    }

    if (options.effort) {
      args.push("--effort", options.effort);
    }

    if (options.maxTurns !== undefined) {
      args.push("--max-turns", String(options.maxTurns));
    }

    if (options.structuredOutput) {
      args.push("--output-format", "json");
    }

    args.push(...assistantArgs(options, context));
    return args;
  }
}
