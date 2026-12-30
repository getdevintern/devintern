/**
 * Core types for the agent harness abstraction.
 */

import type { ClassifyLimit, HarnessLimitExit, TaskEventSupport } from "./limit-types.js";

/**
 * How the agent should run relative to workspace mutation.
 *
 * - `default` — full execution path (implementation). Permission-skipping
 *   follows `skipPermissions` as today.
 * - `plan` — plan-focused behavior defined by the agent CLI (explore + draft a
 *   plan). Where the CLI enforces it, source files are not mutated.
 * - `readonly` — no workspace file mutations, where the CLI can enforce that.
 *
 * Prefer real CLI enforcement only. Harnesses that cannot enforce a mode must
 * report it as unsupported and fail closed when that mode is requested.
 */
export type AgentRunMode = "default" | "plan" | "readonly";

/**
 * Reasoning-effort levels shared by harnesses that expose the concept
 * (e.g. a dedicated CLI flag, a config override, or a model-string suffix).
 * Validate raw config input with {@link parseAgentEffort} in `src/effort.ts`.
 */
export type AgentEffort = "low" | "medium" | "high";

export interface AgentRunOptions {
  /** Maximum conversation turns (if supported by the agent). */
  maxTurns?: number;
  /** Skip permission prompts (if supported). Ignored when `mode` is plan/readonly. */
  skipPermissions?: boolean;
  /** Model override, format is agent-specific. */
  model?: string;
  /**
   * Reasoning-effort override alongside {@link AgentRunOptions.model}.
   * Emitted only by harnesses with `AgentHarness.supportsEffort`; others
   * ignore it (runners warn). See `src/effort.ts` for the per-harness table.
   */
  effort?: AgentEffort;
  /**
   * Absolute path to the directory the agent should operate in.
   *
   * Most harnesses inherit the working directory from the spawned process's
   * `cwd`, but some (e.g. opencode) ignore it and default to `$HOME` unless a
   * directory is passed explicitly via a CLI flag. Harnesses that need it emit
   * the appropriate flag; harnesses that honor `cwd` ignore this option.
   */
  workingDir?: string;
  /**
   * Execution mode. Defaults to `"default"` (full implementation).
   * Constrained modes require harness support; runners fail closed otherwise.
   */
  mode?: AgentRunMode;
  /**
   * Extra tools to allow on top of a constrained mode's default toolset,
   * using the harness's own tool naming (e.g. Claude Code `mcp__notion` to
   * allow a whole MCP server, or `mcp__figma__get_design_context` for a
   * single tool). Only honored in plan/readonly mode by harnesses with a
   * native allowlist flag (currently claude-code); others ignore it.
   *
   * Caution: allowing a whole MCP server also allows its write tools — the
   * mode then only guarantees no direct workspace file edits, not absence of
   * MCP-side effects. Prefer per-tool entries where possible.
   */
  allowedTools?: readonly string[];
  /**
   * Tools to turn off for this run, using the harness's own tool naming.
   * Honored by harnesses with a native deny flag (currently claude-code
   * `--disallowedTools`); others ignore it. Used for turns whose answer must
   * arrive as final-message text, e.g. review verdicts that must not go through
   * a tool-based reporter such as `ReportFindings`.
   */
  disallowedTools?: readonly string[];
  /** Suppress non-essential console output. */
  silent?: boolean;
  /** Enable verbose logging. */
  verbose?: boolean;
  /** How to feed the prompt to the agent. */
  inputMethod?: "arg" | "stdin";
  /**
   * Local file paths to surface in the prompt as an "Attached files" section
   * (docs, transcripts, images, etc.). Agents are expected to open them via
   * their normal file tools.
   */
  attachmentPaths?: readonly string[];
  /**
   * Image subset for harnesses with native multimodal CLI flags (e.g. Codex
   * `-i`). Paths here should also appear in {@link attachmentPaths} (or will
   * be injected into the prompt automatically).
   */
  imagePaths?: readonly string[];
  /**
   * Request machine-readable structured (JSON) output from the agent CLI
   * instead of styled transcript text. Opt-in: the plain-text default keeps
   * transcript-based detectors (usage limit, max turns) working unchanged.
   *
   * Requires harness support (`AgentHarness.supportsStructuredOutput`);
   * runners fail closed with {@link UnsupportedStructuredOutputError}
   * otherwise instead of silently falling back to text. When supported, the
   * harness emits the CLI's JSON flag (e.g. Claude Code `--output-format
   * json`, Codex `--json`, Cline `--json`) and the run result carries the
   * parsed payload in {@link AgentRunResult.structured}; raw `stdout` /
   * `stderr` are still returned as today, and streaming callbacks keep
   * receiving the raw chunks.
   */
  structuredOutput?: boolean;
  /**
   * Parse the agent's output into normalized {@link AgentStreamEvent}s and
   * deliver them through {@link onEvent} as they arrive. Opt-in: requires
   * `AgentHarness.supportsStreamEvents`; runners fail closed with
   * `UnsupportedHarnessFeatureError` otherwise. Mutually exclusive with
   * {@link structuredOutput} (both select the CLI's output format).
   */
  streamEvents?: boolean;
  /** Receives normalized events when {@link streamEvents} is set. */
  onEvent?: (event: AgentStreamEvent) => void;
  /**
   * Continue an earlier agent session (the `sessionId` of a previous run's
   * `session` event). Requires `AgentHarness.supportsResume`.
   */
  resumeSessionId?: string;
  /**
   * Id to start a new agent session under, from
   * {@link AgentSessionResume.createSessionId}, so the run can be resumed
   * later with {@link AgentRunOptions.resumeSessionId}. Ignored with
   * `resumeSessionId` and by harnesses whose CLI picks the id itself.
   */
  newSessionId?: string;
  /**
   * MCP servers to make available for this run only, keyed by server name
   * (letters, digits, `_` and `-`). Requires `AgentHarness.supportsMcpConfig`.
   * Where the CLI allows it, the user's own MCP servers are not loaded.
   */
  mcpServers?: Readonly<Record<string, McpServerConfig>>;
  /**
   * Keep the user's own MCP servers loaded next to {@link mcpServers}. Off by
   * default (an injected set replaces them where the CLI allows it); worker
   * runs turn it on so servers a run could use before keep working.
   */
  keepUserMcpServers?: boolean;
  /** Called with each stdout chunk as the agent runs (for live output streaming). */
  onStdout?: (chunk: string) => void;
  /** Called with each stderr chunk as the agent runs (for live status updates). */
  onStderr?: (chunk: string) => void;
}

/** Captured output of a finished agent process. */
export interface AgentProcessOutput {
  stdout: string;
  stderr: string;
}

/**
 * How an unattended, plain-text run of a harness can be continued in the same
 * conversation by a later process ({@link AgentRunOptions.resumeSessionId}).
 * A harness provides this only when its CLI both exposes the session id of
 * such a run and reports a missing session in a recognizable way.
 */
export interface AgentSessionResume {
  /**
   * For CLIs that accept a caller-chosen id: a fresh id to pass as
   * {@link AgentRunOptions.newSessionId}. Omitted when the CLI picks the id.
   */
  createSessionId?(): string;
  /**
   * For CLIs that pick the id: the id a run reported in its output, or
   * undefined when the output carries none. Works on partial output (a run
   * stopped by a usage limit).
   */
  readSessionId?(output: AgentProcessOutput): string | undefined;
  /**
   * Whether a failed resume run never started because the CLI has no session
   * `sessionId` (expired, deleted, or recorded for another directory).
   */
  isSessionMissing(output: AgentProcessOutput, sessionId: string): boolean;
}

/** A stdio MCP server injected into a single agent run. */
export interface McpServerConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /**
   * Tools of this server the agent may call, by the server's own tool names
   * (`get_design_context`), or `"all"` to allow every tool. A list needs
   * `AgentHarness.supportsMcpToolAllowList` (runs fail closed otherwise) and
   * must not be empty. Left unset, the harness applies no per-server rule.
   */
  allowedTools?: readonly string[] | "all";
}

/** Token counts reported by the agent CLI at the end of a turn. */
export interface AgentStreamUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  /** Input written to the prompt cache; absent when the CLI did not report it (older Codex). */
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

/**
 * Harness-independent event emitted while an agent runs with
 * {@link AgentRunOptions.streamEvents}.
 *
 * Text and reasoning arrive as deltas grouped by `id`; an `*-end` event closes
 * the part and is only sent after at least one delta for that `id`. A run
 * ends with exactly one `done` or `error` event.
 */
export type AgentStreamEvent =
  | { type: "session"; sessionId: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
  | { type: "tool-result"; toolCallId: string; output: unknown; isError: boolean }
  | ({ type: "usage" } & AgentStreamUsage)
  | { type: "done"; result?: string }
  | { type: "error"; message: string };

/** Callbacks a harness stream parser reports into. */
export interface AgentStreamParserSink {
  emit(event: AgentStreamEvent): void;
  /** Diagnostic for ignored or unparseable lines (shown in verbose mode). */
  log(message: string): void;
}

/** Turns one parsed stdout line (JSON value) into zero or more events. */
export interface AgentStreamLineParser {
  /** Handle one complete stdout line that parsed as JSON. */
  line(value: unknown): void;
  /**
   * Called once after the last line, before the stream checks for a terminal
   * event. A parser may emit a deferred `error` here; events after a
   * terminal event are dropped.
   */
  end?(): void;
}

/** Extra inputs for {@link AgentHarness.buildArgs} prepared by the invocation builder. */
export interface HarnessBuildContext {
  /**
   * Path of the MCP config file written for {@link AgentRunOptions.mcpServers}
   * when the harness implements `renderMcpConfigFile`.
   */
  mcpConfigPath?: string;
}

export interface AgentRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** True when CLI output indicates the agent hit a max-turns limit. */
  maxTurnsReached: boolean;
  /**
   * Parsed structured output when {@link AgentRunOptions.structuredOutput}
   * was requested; absent otherwise (existing callers are unaffected).
   */
  structured?: StructuredOutputResult;
}

/** Options for {@link AgentHarness.probe} and the shared version probe helpers. */
export interface HarnessProbeOptions {
  /**
   * Environment for the spawned probe process. Defaults to `process.env`.
   * Pass the environment the real run will use so the probe sees the same
   * HOME/XDG directories (a CLI may fail `--version` when its log directory
   * is read-only).
   */
  env?: NodeJS.ProcessEnv | Record<string, string>;
  /** Longest the probe process may run, in milliseconds. Defaults to `PROBE_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/**
 * Best-effort capability snapshot of an installed harness CLI, produced by
 * {@link AgentHarness.probe} before {@link AgentHarness.buildArgs} runs.
 *
 * Missing fields mean "unknown": callers must treat the CLI as its baseline
 * version rather than failing, so a probe error never aborts a run.
 */
export interface HarnessProbe {
  /** Raw version string reported by the CLI, when detected (e.g. `"2.0.23"`). */
  version?: string;
  /** Parsed major version (e.g. `2` for `"2.0.23"`). */
  major?: number;
  /** Parsed minor version (e.g. `0` for `"2.0.23"`). */
  minor?: number;
  /** Whether the CLI's help lists `--print` (Kimi: legacy `kimi-cli` only). */
  printFlag?: boolean;
  /** Parsed patch version (e.g. `23` for `"2.0.23"`). */
  patch?: number;
}

/** Complete invocation for a harness run: argv plus spawn-environment overlays. */
export interface HarnessInvocation {
  /** Argument vector passed to the harness executable (excluding the prompt). */
  args: string[];
  /**
   * Environment variables the CLI needs on top of the inherited environment
   * (e.g. Opencode v2 reads its working directory and log level from `$PWD`
   * and `OPENCODE_*`). Absent when the harness needs no overrides.
   */
  env?: Record<string, string>;
  /**
   * Removes temporary files created for this invocation (e.g. an MCP config
   * file). Present only when something was created; call it once the agent
   * process has exited.
   */
  cleanup?: () => void;
}

/**
 * Outcome of parsing structured (JSON) agent output requested via
 * {@link AgentRunOptions.structuredOutput}.
 */
export interface StructuredOutputResult {
  /** True when a JSON payload was recovered from the agent's stdout. */
  ok: boolean;
  /**
   * Parsed payload. A single JSON document (object or array) is returned
   * as-is; NDJSON event streams are returned as an array of parsed objects.
   */
  value?: unknown;
  /**
   * Human-readable reason when `ok` is false (empty output, no JSON found,
   * malformed or truncated payload). `stdout`/`stderr` remain available for
   * caller-side diagnostics.
   */
  error?: string;
}

/**
 * Abstraction over a specific AI agent CLI (Claude Code, Opencode, Codex, etc.).
 */
export interface AgentHarness {
  /** Machine-readable identifier, e.g. "claude-code" or "opencode". */
  readonly name: string;
  /** Human-readable name, e.g. "Claude Code". */
  readonly displayName: string;
  /** Default executable name or path. */
  readonly defaultPath: string;
  /**
   * Constrained modes this harness can enforce via native CLI flags.
   * Empty / omitted means only `"default"` is supported.
   */
  readonly supportedModes?: readonly Exclude<AgentRunMode, "default">[];
  /**
   * Whether this harness accepts a CLI turn limit (`--max-turns` or
   * equivalent) and can emit a max-turns diagnostic. Omitted / false means
   * callers skip transcript scanning so tool output cannot be mistaken for a
   * turn-limit error.
   */
  readonly supportsMaxTurns?: boolean;
  /**
   * Whether this harness's CLI can stay alive after it hit a usage limit.
   * Runners then stop the process once the limit message has been its last
   * output for a while. Omitted / false means the process is left to exit (or
   * time out) on its own.
   */
  readonly hangsAfterUsageLimit?: boolean;
  /**
   * Decide whether a finished run of this CLI hit a usage limit, from its exit
   * code, typed events (when it ran with {@link taskEvents}) and final output
   * lines. Omitted means the shared text detector (`classifyUsageLimitAtExit`).
   */
  readonly classifyLimit?: ClassifyLimit;
  /**
   * The CLI's error message when the provider refused the network of a failed
   * run. Omitted means this CLI's blocks are not told apart from failures.
   */
  readonly classifyProviderBlock?: (exit: HarnessLimitExit) => string | undefined;
  /**
   * How task runs use this CLI's typed event output. `spawnAgent` applies it
   * and hands callers the same plain text the CLI prints without it.
   */
  readonly taskEvents?: TaskEventSupport;
  /**
   * Whether this harness's CLI can emit machine-readable structured (JSON)
   * output when {@link AgentRunOptions.structuredOutput} is requested
   * (e.g. Claude Code `--output-format json`, Codex `--json`, Cline
   * `--json`). Omitted / false means unsupported: runners fail closed with
   * {@link UnsupportedStructuredOutputError} rather than silently returning
   * plain text. Supporting harnesses emit the appropriate flag in
   * {@link buildArgs}.
   */
  readonly supportsStructuredOutput?: boolean;
  /**
   * Whether this harness can apply {@link AgentRunOptions.effort} — via a
   * dedicated CLI flag (Claude Code / Grok / `agy` / Reasonix `--effort`), a
   * differently named flag (Cline `--thinking <level>`, Opencode/Kilo
   * `--variant <level>`), a config override (Codex `-c
   * model_reasoning_effort="…"`), or by composing it into the model string
   * (pi `<id>:<thinking>`). Omitted / false means the option is ignored:
   * runners emit a one-line warning instead of failing, so a failover chain
   * mixing capable and incapable harnesses degrades cleanly.
   */
  readonly supportsEffort?: boolean;
  /**
   * Optional harness-specific guidance appended to the runner warning when
   * `effort` is requested but {@link supportsEffort} is false. Use it to name
   * the configuration surface the CLI actually reads (e.g. a profile file).
   */
  readonly effortUnsupportedHint?: string;
  /**
   * Whether this harness's constrained modes still allow unrestricted
   * network and MCP tool use (web search, web fetch, MCP servers).
   *
   * Omitted / false means constrained modes may deny external tools — e.g.
   * Codex's read-only sandbox disables network entirely, and Claude Code's
   * plan permission mode denies MCP tools without a read-only annotation
   * (fatal in non-interactive runs). Callers whose agents need web/MCP
   * access must skip constrained modes unless this is true.
   */
  readonly constrainedModeAllowsExternalTools?: boolean;
  /**
   * Whether {@link AgentRunOptions.streamEvents} is supported: the CLI has a
   * machine-readable event stream and the harness provides
   * {@link createStreamParser}. Omitted / false fails closed.
   */
  readonly supportsStreamEvents?: boolean;
  /** Whether {@link AgentRunOptions.resumeSessionId} is supported. */
  readonly supportsResume?: boolean;
  /**
   * Set when an unattended run can be interrupted and later continued in the
   * same session. Omitted means callers must start a fresh session.
   */
  readonly sessionResume?: AgentSessionResume;
  /** Whether {@link AgentRunOptions.mcpServers} is supported. */
  readonly supportsMcpConfig?: boolean;
  /**
   * Whether the CLI enforces {@link McpServerConfig.allowedTools}: tools of an
   * injected server that are not listed cannot be called.
   */
  readonly supportsMcpToolAllowList?: boolean;
  /**
   * Whether server `env` values reach the MCP server through the agent
   * process's own environment ({@link AgentHarness.buildEnv}) instead of the
   * command line, for CLIs that take no config file.
   */
  readonly mcpEnvViaProcessEnv?: boolean;
  /**
   * For CLIs that read injected MCP servers from a file: render the file
   * contents. The invocation builder writes it to a private temp file, passes
   * the path as {@link HarnessBuildContext.mcpConfigPath} and removes it via
   * {@link HarnessInvocation.cleanup}.
   */
  renderMcpConfigFile?(servers: Readonly<Record<string, McpServerConfig>>): string;
  /**
   * Whether `readonly` mode combined with {@link AgentRunOptions.mcpServers}
   * and {@link AgentRunOptions.allowedTools} lets the agent call exactly the
   * allowed injected MCP tools while the CLI blocks file edits, shell
   * commands and every other tool. Narrower than
   * {@link constrainedModeAllowsExternalTools}, which is about network and
   * the user's own MCP servers in plain constrained runs.
   */
  readonly readonlyModeAllowsInjectedMcpTools?: boolean;
  /**
   * Create a parser for one run's event stream. Required when
   * {@link supportsStreamEvents} is true.
   */
  createStreamParser?(sink: AgentStreamParserSink): AgentStreamLineParser;
  /**
   * Best-effort probe of the installed CLI (typically its version), run
   * before {@link buildArgs} so version-dependent flags can be chosen. A result
   * with any field besides `version` is reused for the executable; otherwise the
   * next invocation probes again. Implementations must not throw; return `{}`
   * when the version is unknown so callers fall back to baseline behavior.
   *
   * @param executablePath - Resolved path/command of the CLI to probe.
   * @param options - Optional environment for the probe process (defaults to
   *   `process.env`).
   * @returns Capability snapshot, or `{}` when nothing could be determined.
   */
  probe?(
    executablePath: string,
    options?: HarnessProbeOptions,
  ): Promise<HarnessProbe> | HarnessProbe;
  /**
   * Build CLI arguments for the given run options.
   *
   * Does not include the prompt; runners append the prompt separately.
   * When `options.mode` is plan/readonly, must not emit write/YOLO flags.
   *
   * @param options - Per-run flags (model, permissions, turns, mode, etc.).
   * @param probe - Capability snapshot from {@link probe} when available. A
   *   harness with version-dependent flags uses this to pick the right shape;
   *   when omitted it must assume the baseline (pre-probe) CLI contract.
   * @param context - Resources prepared by the invocation builder (e.g. the
   *   MCP config file path).
   * @returns Argument vector passed to the agent executable before the prompt.
   */
  buildArgs(
    options: AgentRunOptions,
    probe?: HarnessProbe,
    context?: HarnessBuildContext,
  ): string[];
  /**
   * Environment overrides the CLI needs on top of the inherited environment.
   *
   * Some harnesses locate their working directory or log level from the
   * environment rather than a CLI flag. Only the keys returned here are
   * overlaid (the runner keeps the rest of the parent environment); omit the
   * method when no overrides are needed.
   *
   * @param options - Per-run options (working directory, etc.).
   * @param probe - Capability snapshot from {@link probe} when available.
   * @returns Environment overlay, or `undefined` for none.
   */
  buildEnv?(options: AgentRunOptions, probe?: HarnessProbe): Record<string, string> | undefined;
  /**
   * If set, the runner passes the prompt as this flag instead of as a
   * positional argument (e.g. `--prompt "text"` rather than just `"text"`).
   * Use this when the CLI expects the prompt as a flag value.
   */
  readonly promptFlag?: string;
  /**
   * Native file-input flag (e.g. Muse Code `--prompt-file`) that accepts a path
   * holding the full prompt. Used only when the prompt is too large for one
   * argv entry: {@link buildPromptArgs} writes the prompt to a private temp
   * file and emits this flag instead of a short "read this file" pointer, so
   * the CLI receives the complete prompt through its own file surface.
   *
   * Falls back to `promptFlag` or a positional argument when the temp file
   * cannot be written.
   */
  readonly promptFileFlag?: string;
  /**
   * End-of-options marker (e.g. `--`) that this CLI honors before positional
   * arguments. When set and a positional prompt starts with `-`,
   * {@link buildPromptArgs} emits the marker before the prompt so flag-like
   * prompt text (markdown frontmatter, bullet lists) is not parsed as CLI
   * flags. Only set this when the CLI reliably treats everything after the
   * marker as positional.
   */
  readonly endOfOptionsMarker?: string;
  /**
   * How image attachments from {@link AgentRunOptions.imagePaths} are delivered.
   *
   * - `"path"` (default) — list paths in the prompt only.
   * - `"native"` — also emit CLI flags via {@link buildImageArgs} after the prompt.
   */
  readonly imageInput?: "native" | "path";
  /**
   * Build trailing CLI args for native image attachment (e.g. Codex `-i`).
   * Only used when {@link imageInput} is `"native"`.
   *
   * @param paths - Absolute image file paths.
   * @returns Args appended after the prompt by the runner.
   */
  buildImageArgs?(paths: readonly string[]): string[];
}

export interface ResolvedHarness {
  harness: AgentHarness;
  /** Resolved executable path. */
  path: string;
}
