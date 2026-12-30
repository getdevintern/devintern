/**
 * Codex CLI harness.
 *
 * CLI: codex exec --skip-git-repo-check [--sandbox workspace-write -c 'approval_policy="never"' <network config>] [--model <model>] [-c 'model_reasoning_effort="…"'] [prompt]
 *
 * Uses `codex exec` (non-interactive mode) so the agent runs without
 * launching the TUI.
 *
 * Modes:
 * - plan / readonly → `--sandbox read-only` (OS-enforced; no file writes)
 * - Default + skipPermissions → `--sandbox workspace-write` with approval and
 *   network/local-binding config overrides
 *
 * Constrained-mode caveats (per OpenAI approvals/security docs, 2026-07):
 * shell still works in the read-only sandbox (filesystem is read-only at the
 * OS level), but network is disabled inside it. MCP servers are spawned
 * outside the sandbox and are NOT restricted by it — read-only mode is not a
 * guarantee against MCP-side effects.
 *
 * Assistant features (opt-in; worker runs without them keep the args above):
 * - Task runs keep plain-text output; their typed events come from the session
 *   log Codex writes (`task-events/codex.ts`).
 * - `streamEvents` → `--json` (JSONL thread/turn/item events), parsed by
 *   `stream-parsers/codex-json.ts`.
 * - `resumeSessionId` → `exec [options] resume <id> [prompt]` (Codex
 *   0.173). The `exec` options stay before the subcommand: `--sandbox` exists
 *   only on `exec`, while `-c`, `--json`, `--model` and
 *   `--skip-git-repo-check` are accepted on both.
 * - `mcpServers` → `-c mcp_servers.<name>.command=…` / `.args=[…]`
 *   overrides (values are TOML; JSON strings and string arrays are valid
 *   TOML). The user's own `config.toml` servers keep loading. Server `env`
 *   never goes on the command line (its values are often tokens): the
 *   override is `env_vars=["NAME"]`, which makes Codex forward those
 *   variables from its own environment, and `buildEnv` puts the values there.
 *   A server's `allowedTools` list becomes `enabled_tools=[…]` (tools not
 *   listed are not exposed to the model) and sets
 *   `default_tools_approval_mode="approve"`, so listed tools run unattended.
 *   Verified against Codex 0.175: `mcp list` accepts these keys, and a key an
 *   older Codex does not know is rejected at startup ("unknown configuration
 *   field"), so an old CLI fails the run instead of dropping the allow-list.
 *
 * `readonlyModeAllowsInjectedMcpTools` is unset (it is not needed for the
 * dashboard assistant, which runs in the default mode inside the agent sandbox):
 * Codex cannot limit a readonly run to one MCP server's tools. The
 * read-only sandbox blocks file writes but still lets the agent run (read-only)
 * shell commands, MCP servers from the user's `config.toml` still load
 * alongside the injected ones, and there is no tool allowlist equivalent to
 * Claude Code's `--allowedTools`, so `allowedTools` is ignored. Whether
 * injected MCP tools are auto-approved under `approval_policy="never"` was
 * not verified live (the CLI could not authenticate in the test sandbox).
 *
 * @see https://platform.openai.com/docs/codex
 */

import { classifyCodexLimit } from "../classify-limit.js";
import { effectiveSkipPermissions, isConstrainedMode, assertModeSupported } from "../modes.js";
import { codexTaskEvents } from "../task-events/codex.js";
import { createCodexStreamParser } from "../stream-parsers/codex-json.js";
import type {
  AgentEffort,
  AgentHarness,
  AgentRunOptions,
  AgentSessionResume,
  AgentStreamLineParser,
  AgentStreamParserSink,
  McpServerConfig,
} from "../types.js";

export type CodexNetworkPolicy = "open" | { allowedDomains: readonly string[] };

const CODEX_NETWORK_CONFIG_PREFIXES = [
  "sandbox_workspace_write.network_access=",
  "features.network_proxy.enabled=",
  "features.network_proxy.allow_local_binding=",
  "features.network_proxy.domains=",
] as const;

/**
 * Build Codex config overrides for an autonomous workspace-write run.
 *
 * Codex keeps network access off by default in `workspace-write`. DevIntern's
 * default sandbox policy is network-open, and agent workflows need both
 * external services and localhost dev servers, so express that policy through
 * Codex's network proxy rather than falling back to full filesystem access.
 */
export function buildCodexNetworkArgs(network: CodexNetworkPolicy = "open"): string[] {
  const domains = network === "open" ? ["*"] : network.allowedDomains;
  const domainRules = domains.map((domain) => `${JSON.stringify(domain)} = "allow"`).join(", ");

  return [
    "-c",
    "sandbox_workspace_write.network_access=true",
    "-c",
    "features.network_proxy.enabled=true",
    "-c",
    "features.network_proxy.allow_local_binding=true",
    "-c",
    `features.network_proxy.domains={ ${domainRules} }`,
  ];
}

/**
 * Replace network-related Codex config overrides on an invocation.
 *
 * Native sandbox wrapping may receive args that already came from
 * {@link CodexHarness.buildArgs}; filtering first makes the outer policy the
 * effective one without accumulating duplicate `-c` values.
 */
export function applyCodexNetworkArgs(
  args: readonly string[],
  network: CodexNetworkPolicy,
): string[] {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (
      arg === "-c" &&
      typeof value === "string" &&
      CODEX_NETWORK_CONFIG_PREFIXES.some((prefix) => value.startsWith(prefix))
    ) {
      index += 1;
      continue;
    }
    if (typeof arg === "string") {
      filtered.push(arg);
    }
  }
  filtered.push(...buildCodexNetworkArgs(network));
  return filtered;
}

/**
 * Build the Codex `-c model_reasoning_effort="…"` config override for an
 * effort requested via {@link AgentRunOptions.effort}.
 *
 * Applies to the reasoning-capable models in the Codex/OpenAI lineup; Codex
 * ignores the override for models without reasoning, so no per-model
 * gating here.
 *
 * @param effort - Validated effort level.
 * @returns Config-override args appended to `codex exec`.
 */
export function buildCodexEffortArgs(effort: AgentEffort): string[] {
  return ["-c", `model_reasoning_effort="${effort}"`];
}

/**
 * Build Codex `-c mcp_servers.<name>.*` overrides for injected MCP servers.
 * Server names are validated by `assertRunFeaturesSupported` (bare TOML keys).
 * `env` appears only as variable names (`env_vars`); the values travel in the
 * process environment, see {@link buildCodexMcpEnv}.
 *
 * @param servers - Servers keyed by name.
 * @returns Config-override args appended to `codex exec`.
 */
export function buildCodexMcpArgs(servers: Readonly<Record<string, McpServerConfig>>): string[] {
  const args: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    const key = `mcp_servers.${name}`;
    args.push("-c", `${key}.command=${JSON.stringify(server.command)}`);
    args.push("-c", `${key}.args=${JSON.stringify(server.args)}`);
    const envNames = Object.keys(server.env ?? {});
    if (envNames.length > 0) {
      args.push("-c", `${key}.env_vars=${JSON.stringify(envNames)}`);
    }
    if (server.allowedTools !== undefined) {
      if (server.allowedTools !== "all") {
        args.push("-c", `${key}.enabled_tools=${JSON.stringify(server.allowedTools)}`);
      }
      args.push("-c", `${key}.default_tools_approval_mode="approve"`);
    }
  }
  return args;
}

/**
 * Environment overlay carrying the values of injected servers' `env`, which
 * Codex forwards by name (`env_vars`).
 *
 * @param servers - Servers keyed by name.
 * @returns The variables, or `undefined` when no server sets any.
 * @throws {Error} when two servers need different values under one name.
 */
function buildCodexMcpEnv(
  servers: Readonly<Record<string, McpServerConfig>>,
): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  for (const [name, server] of Object.entries(servers)) {
    for (const [key, value] of Object.entries(server.env ?? {})) {
      if (key in env && env[key] !== value) {
        throw new Error(
          `Codex forwards MCP env by name, but MCP server "${name}" needs a different ${key} than another server.`,
        );
      }
      env[key] = value;
    }
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

export class CodexHarness implements AgentHarness {
  readonly name = "codex";
  readonly displayName = "Codex";
  readonly defaultPath = "codex";
  readonly supportedModes = ["plan", "readonly"] as const;
  /** Codex `exec` accepts images via `-i` after the prompt. */
  readonly imageInput = "native" as const;
  /**
   * `--json` prints stdout as newline-delimited JSON events (thread/turn/item).
   */
  readonly supportsStructuredOutput = true;
  /**
   * Reasoning effort applies via the `-c` config-override mechanism
   * (`model_reasoning_effort`); see {@link buildCodexEffortArgs}.
   */
  readonly supportsEffort = true;
  /**
   * The prompt is a positional argument parsed by clap; without this marker a
   * prompt starting with `-` (e.g. markdown frontmatter) fails with a usage
   * error. Verified `codex exec -- "<prompt>"` executes normally.
   */
  readonly endOfOptionsMarker = "--";
  readonly supportsStreamEvents = true;
  readonly taskEvents = codexTaskEvents;
  readonly classifyLimit = classifyCodexLimit;
  readonly supportsResume = true;
  /**
   * `codex exec` picks the id and prints it in the startup header on stderr
   * (`session id: <uuid>`), before the prompt is echoed. Resuming an unknown
   * id exits 1 with `no rollout found for thread id <id>` (Codex 0.178).
   */
  readonly sessionResume: AgentSessionResume = {
    readSessionId: ({ stderr }) =>
      /^session id:[ \t]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[ \t]*$/im.exec(
        stderr,
      )?.[1],
    isSessionMissing: ({ stdout, stderr }, sessionId) =>
      `${stdout}\n${stderr}`.includes(`no rollout found for thread id ${sessionId}`),
  };
  readonly supportsMcpConfig = true;
  /** `enabled_tools`; see the module comment. */
  readonly supportsMcpToolAllowList = true;
  /** `env_vars` names plus {@link buildEnv}; see the module comment. */
  readonly mcpEnvViaProcessEnv = true;

  createStreamParser(sink: AgentStreamParserSink): AgentStreamLineParser {
    return createCodexStreamParser(sink);
  }

  /** Values of injected MCP servers' `env`, forwarded by name (`env_vars`). */
  buildEnv(options: AgentRunOptions): Record<string, string> | undefined {
    return options.mcpServers ? buildCodexMcpEnv(options.mcpServers) : undefined;
  }

  /**
   * Build trailing `-i` flags for native image attachment.
   *
   * Must be appended **after** the prompt in `codex exec` mode.
   *
   * @param paths - Absolute image file paths.
   */
  buildImageArgs(paths: readonly string[]): string[] {
    const args: string[] = [];
    for (const path of paths) {
      if (path.trim()) {
        args.push("-i", path);
      }
    }
    return args;
  }

  /**
   * Build `codex exec` flags for non-interactive execution.
   *
   * @param options - Supports `mode`, `skipPermissions` (sandbox + approval),
   *   `model`, `effort` (`-c model_reasoning_effort="…"`), and
   *   `structuredOutput` / `streamEvents` (`--json`), `mcpServers` and
   *   `resumeSessionId`.
   * @returns Args starting with `exec`; prompt is appended as a positional argument.
   */
  buildArgs(options: AgentRunOptions): string[] {
    assertModeSupported(this, options.mode);
    // The embedding application owns cwd selection and any repository gate.
    // Codex's interactive trust check cannot be answered in `exec` mode and can
    // reject otherwise valid repositories that have not previously been opened
    // in Codex, so bypass it for every non-interactive harness invocation.
    const args: string[] = ["exec", "--skip-git-repo-check"];

    if (isConstrainedMode(options.mode)) {
      // Hard read-only sandbox for both plan and readonly (Codex has no separate plan flag).
      args.push("--sandbox", "read-only", "-c", 'approval_policy="never"');
    } else if (effectiveSkipPermissions(options)) {
      args.push(
        "--sandbox",
        "workspace-write",
        "-c",
        'approval_policy="never"',
        ...buildCodexNetworkArgs(),
      );
    }

    if (options.model) {
      args.push("--model", options.model);
    }

    if (options.effort) {
      args.push(...buildCodexEffortArgs(options.effort));
    }

    if (options.structuredOutput || options.streamEvents) {
      args.push("--json");
    }

    if (options.mcpServers) {
      args.push(...buildCodexMcpArgs(options.mcpServers));
    }

    // Codex does not currently support --max-turns in exec mode.
    // If it adds support in the future, uncomment the following:
    // if (options.maxTurns !== undefined) {
    //   args.push("--max-turns", String(options.maxTurns));
    // }

    if (options.resumeSessionId !== undefined) {
      // Subcommand last: the prompt and `-i` images follow it positionally.
      args.push("resume", options.resumeSessionId);
    }

    return args;
  }
}
