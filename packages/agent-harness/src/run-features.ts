/**
 * Capability checks for the opt-in run features used by the dashboard
 * assistant: normalized event streaming, session resume and MCP config
 * injection. Like structured output, an unsupported request fails closed
 * with a typed error instead of silently running without the feature.
 */

import type { AgentHarness, AgentRunOptions } from "./types.js";

/** Opt-in run features that need harness support. */
export type HarnessFeature = "streamEvents" | "resume" | "mcpConfig";

const FEATURE_LABELS: Record<HarnessFeature, string> = {
  streamEvents: "streaming agent events (streamEvents)",
  resume: "session resume (resumeSessionId)",
  mcpConfig: "MCP config injection (mcpServers)",
};

/** Error thrown when a run requests a feature the harness cannot provide. */
export class UnsupportedHarnessFeatureError extends Error {
  readonly harnessName: string;
  readonly feature: HarnessFeature;

  constructor(harness: AgentHarness, feature: HarnessFeature) {
    super(
      `${harness.displayName} (${harness.name}) does not support ${FEATURE_LABELS[feature]}. ` +
        `Use a harness that supports it, or omit the option.`,
    );
    this.name = "UnsupportedHarnessFeatureError";
    this.harnessName = harness.name;
    this.feature = feature;
  }
}

/** Error thrown for a run option combination that cannot be honored. */
export class InvalidRunOptionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRunOptionsError";
  }
}

/** MCP server names become CLI config keys (`mcp__<name>__*`, `mcp_servers.<name>`). */
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/;
/** MCP tool names (`allowedTools` entries): the spec's letters, digits, `_`, `-`, `.`. */
const MCP_TOOL_NAME = /^[A-Za-z0-9_.-]+$/;
/** Server env keys. */
const MCP_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * MCP server `env` values may hold tokens. Only a harness that reads injected
 * servers from a private file (`renderMcpConfigFile`) keeps them out of the
 * process list; on other harnesses they would become command-line arguments.
 */
function assertMcpEnvStaysOffCommandLine(
  harness: AgentHarness,
  servers: NonNullable<AgentRunOptions["mcpServers"]>,
): void {
  if (harness.renderMcpConfigFile || harness.mcpEnvViaProcessEnv) {
    return;
  }
  for (const [name, server] of Object.entries(servers)) {
    if (Object.keys(server.env ?? {}).length > 0) {
      throw new InvalidRunOptionsError(
        `${harness.displayName} would pass MCP server "${name}" env values on the command line; ` +
          `omit env for this harness.`,
      );
    }
  }
}

/** Validate env keys and tool allow-lists of injected servers; fails closed. */
function assertMcpServerDetails(
  harness: AgentHarness,
  servers: NonNullable<AgentRunOptions["mcpServers"]>,
): void {
  for (const [name, server] of Object.entries(servers)) {
    for (const key of Object.keys(server.env ?? {})) {
      if (!MCP_ENV_NAME.test(key)) {
        throw new InvalidRunOptionsError(`Invalid env name "${key}" for MCP server "${name}".`);
      }
    }
    const tools = server.allowedTools;
    if (tools === undefined || tools === "all") {
      continue;
    }
    if (tools.length === 0 || tools.some((tool) => !MCP_TOOL_NAME.test(tool))) {
      throw new InvalidRunOptionsError(
        `MCP server "${name}" allowedTools must be "all" or a non-empty list of tool names.`,
      );
    }
    if (harness.supportsMcpToolAllowList !== true) {
      throw new InvalidRunOptionsError(
        `${harness.displayName} cannot enforce a tool allow-list for MCP server "${name}".`,
      );
    }
  }
}

/**
 * Fail closed when a run requests stream events, resume or MCP servers from
 * a harness without the capability, or combines options that conflict.
 * No-op when none of the options are set.
 *
 * @throws {UnsupportedHarnessFeatureError} when a requested feature is unsupported
 * @throws {InvalidRunOptionsError} for conflicting or malformed options
 */
export function assertRunFeaturesSupported(harness: AgentHarness, options: AgentRunOptions): void {
  if (options.streamEvents === true) {
    if (harness.supportsStreamEvents !== true || !harness.createStreamParser) {
      throw new UnsupportedHarnessFeatureError(harness, "streamEvents");
    }
    if (options.structuredOutput === true) {
      throw new InvalidRunOptionsError(
        "streamEvents and structuredOutput both select the agent's output format; request only one.",
      );
    }
  }
  if (options.resumeSessionId !== undefined) {
    if (harness.supportsResume !== true) {
      throw new UnsupportedHarnessFeatureError(harness, "resume");
    }
    if (!options.resumeSessionId.trim() || options.resumeSessionId.startsWith("-")) {
      throw new InvalidRunOptionsError(`Invalid resume session id: "${options.resumeSessionId}".`);
    }
  }
  if (options.mcpServers !== undefined) {
    if (harness.supportsMcpConfig !== true) {
      throw new UnsupportedHarnessFeatureError(harness, "mcpConfig");
    }
    for (const name of Object.keys(options.mcpServers)) {
      if (!MCP_SERVER_NAME.test(name)) {
        throw new InvalidRunOptionsError(
          `Invalid MCP server name "${name}": use letters, digits, "_" and "-" only.`,
        );
      }
    }
    assertMcpServerDetails(harness, options.mcpServers);
    assertMcpEnvStaysOffCommandLine(harness, options.mcpServers);
  }
}
