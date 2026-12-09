import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
import { CodexHarness } from "../src/harnesses/codex.js";
import { GooseHarness } from "../src/harnesses/index.js";
import { buildHarnessInvocation } from "../src/probe.js";
import { InvalidRunOptionsError, assertRunFeaturesSupported } from "../src/run-features.js";
import type { AgentRunOptions } from "../src/types.js";

const claude = new ClaudeCodeHarness();
const codex = new CodexHarness();

const figma: AgentRunOptions = {
  skipPermissions: true,
  keepUserMcpServers: true,
  mcpServers: {
    figma: {
      command: "npx",
      args: ["-y", "figma-mcp"],
      env: { FIGMA_TOKEN: "s3cret-value" },
      allowedTools: ["get_design_context", "get_metadata"],
    },
  },
};

describe("claude-code MCP tool allow-list", () => {
  test("lists exactly the allowed tools as rules and denies the rest with dontAsk", () => {
    const args = claude.buildArgs(figma, undefined, { mcpConfigPath: "/tmp/m.json" });
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).not.toContain("--strict-mcp-config");
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual([
      "--permission-mode",
      "dontAsk",
    ]);
    const rules = args[args.indexOf("--allowedTools") + 1]!.split(",");
    expect(rules.filter((rule) => rule.startsWith("mcp__"))).toEqual([
      "mcp__figma__get_design_context",
      "mcp__figma__get_metadata",
    ]);
    expect(rules).toContain("Bash");
    for (const tool of ["MultiEdit", "NotebookRead", "TaskCreate", "TaskUpdate", "Agent", "Edit", "Write"]) {
      expect(rules).toContain(tool);
    }
    expect(args).toContain("--mcp-config");
  });

  test('"all" allows the whole server and keeps the unattended mode', () => {
    const args = claude.buildArgs(
      {
        skipPermissions: true,
        mcpServers: { docs: { command: "x", args: [], allowedTools: "all" } },
      },
      undefined,
      { mcpConfigPath: "/tmp/m.json" },
    );
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args).toContain("--strict-mcp-config");
  });

  test("the config file carries the server but not the allow-list", () => {
    const file = JSON.parse(claude.renderMcpConfigFile(figma.mcpServers!));
    expect(file.mcpServers.figma).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "figma-mcp"],
      env: { FIGMA_TOKEN: "s3cret-value" },
    });
  });

  test("constrained runs merge the rules into the allowed tools", () => {
    const args = claude.buildArgs({ ...figma, skipPermissions: false, mode: "readonly" }, undefined, {
      mcpConfigPath: "/tmp/m.json",
    });
    expect(args[args.indexOf("--allowedTools") + 1]).toBe(
      "mcp__figma__get_design_context,mcp__figma__get_metadata",
    );
  });
});

describe("codex MCP tool allow-list", () => {
  test("renders enabled_tools and passes env by name only", () => {
    const args = codex.buildArgs(figma);
    expect(args).toContain('mcp_servers.figma.enabled_tools=["get_design_context","get_metadata"]');
    expect(args).toContain('mcp_servers.figma.env_vars=["FIGMA_TOKEN"]');
    expect(args).toContain('mcp_servers.figma.default_tools_approval_mode="approve"');
    expect(args.join(" ")).not.toContain("s3cret-value");
    expect(codex.buildEnv(figma)).toEqual({ FIGMA_TOKEN: "s3cret-value" });
  });

  test('"all" sets no enabled_tools', () => {
    const args = codex.buildArgs({
      skipPermissions: true,
      mcpServers: { docs: { command: "x", args: [], allowedTools: "all" } },
    });
    expect(args.join(" ")).not.toContain("enabled_tools");
  });

  test("two servers needing different values for one variable are refused", () => {
    expect(() =>
      codex.buildEnv({
        mcpServers: {
          a: { command: "x", args: [], env: { TOKEN: "1" } },
          b: { command: "x", args: [], env: { TOKEN: "2" } },
        },
      }),
    ).toThrow(/different TOKEN/);
  });

  test("the invocation carries the env overlay and no secret in argv", async () => {
    const invocation = await buildHarnessInvocation(codex, "/nonexistent/codex", figma);
    expect(invocation.env).toEqual({ FIGMA_TOKEN: "s3cret-value" });
    expect(invocation.args.join(" ")).not.toContain("s3cret-value");
  });
});

describe("allow-list validation", () => {
  test("harnesses that cannot enforce a list refuse it", () => {
    const goose = new GooseHarness();
    expect(goose.supportsMcpToolAllowList).not.toBe(true);
    expect(() => assertRunFeaturesSupported(goose, figma)).toThrow();
  });

  test("an empty list or a bad tool name fails closed", () => {
    for (const allowedTools of [[], ["bad name"], ["a,b"]]) {
      expect(() =>
        assertRunFeaturesSupported(claude, {
          mcpServers: { s: { command: "x", args: [], allowedTools } },
        }),
      ).toThrow(InvalidRunOptionsError);
    }
  });

  test("the temp config file is private and removed on cleanup", async () => {
    const invocation = await buildHarnessInvocation(claude, "/nonexistent/claude", figma);
    const path = invocation.args[invocation.args.indexOf("--mcp-config") + 1]!;
    expect(readFileSync(path, "utf8")).toContain("FIGMA_TOKEN");
    invocation.cleanup?.();
    expect(() => readFileSync(path, "utf8")).toThrow();
  });
});
