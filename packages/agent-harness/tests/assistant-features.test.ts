import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";

import { listAssistantHarnessNames, supportsAssistant } from "../src/assistant.js";
import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
import { CodexHarness, buildCodexMcpArgs } from "../src/harnesses/codex.js";
import { buildHarnessInvocation } from "../src/probe.js";
import {
  AntigravityHarness,
  ClineHarness,
  CursorHarness,
  DeepSeekHarness,
  GooseHarness,
  GrokHarness,
  KiloCodeHarness,
  KimiHarness,
  MuseHarness,
  OpencodeHarness,
  PiHarness,
  QwenCodeHarness,
  ReasonixHarness,
} from "../src/harnesses/index.js";
import {
  InvalidRunOptionsError,
  UnsupportedHarnessFeatureError,
  assertRunFeaturesSupported,
} from "../src/run-features.js";
import type { AgentHarness, AgentRunOptions, McpServerConfig } from "../src/types.js";

const claude = new ClaudeCodeHarness();
const codex = new CodexHarness();

const MCP: Record<string, McpServerConfig> = {
  devintern: {
    command: "/usr/local/bin/devintern",
    args: ["mcp", "--workspace", "/home/u/.devintern"],
    env: { DEVINTERN_TOKEN: 'a"b' },
  },
};

/** Same server without env: Codex rejects env (it would land in argv). */
const MCP_NO_ENV: Record<string, McpServerConfig> = {
  devintern: { command: MCP.devintern.command, args: MCP.devintern.args },
};

const ASSISTANT_RUN: AgentRunOptions = {
  mode: "readonly",
  allowedTools: ["mcp__devintern__*"],
  streamEvents: true,
  resumeSessionId: "ecab366b-313e-4d13-b413-57e6358f08ce",
  mcpServers: MCP,
};

/** Worker-style option sets whose args must not change. */
const WORKER_RUNS: Record<string, AgentRunOptions> = {
  empty: {},
  skip: { skipPermissions: true, model: "opus", effort: "high", maxTurns: 50 },
  readonly: { mode: "readonly", skipPermissions: true },
  plan: { mode: "plan", allowedTools: ["mcp__notion"] },
  structured: { skipPermissions: true, structuredOutput: true },
};

describe("argument snapshots: claude-code", () => {
  test("worker runs without the new options are unchanged", () => {
    const snapshot = Object.fromEntries(
      Object.entries(WORKER_RUNS).map(([name, options]) => [name, claude.buildArgs(options)]),
    );
    expect(snapshot).toEqual({
      empty: [],
      skip: [
        "--dangerously-skip-permissions",
        "--model",
        "opus",
        "--effort",
        "high",
        "--max-turns",
        "50",
      ],
      readonly: ["--permission-mode", "plan", "--allowedTools", "WebFetch,WebSearch"],
      plan: ["--permission-mode", "plan", "--allowedTools", "WebFetch,WebSearch,mcp__notion"],
      structured: ["--dangerously-skip-permissions", "--output-format", "json"],
    });
  });

  test("assistant run: dontAsk, no built-in tools, strict MCP config, stream-json, resume", () => {
    expect(
      claude.buildArgs({ ...ASSISTANT_RUN, model: "sonnet" }, undefined, {
        mcpConfigPath: "/tmp/devintern-mcp-x/mcp.json",
      }),
    ).toEqual([
      "--permission-mode",
      "dontAsk",
      "--tools",
      "",
      "--allowedTools",
      "mcp__devintern__*",
      "--model",
      "sonnet",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--resume",
      "ecab366b-313e-4d13-b413-57e6358f08ce",
      "--mcp-config",
      "/tmp/devintern-mcp-x/mcp.json",
      "--strict-mcp-config",
    ]);
  });

  test("each new option on its own", () => {
    expect(claude.buildArgs({ streamEvents: true })).toEqual([
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ]);
    expect(claude.buildArgs({ resumeSessionId: "s1", skipPermissions: true })).toEqual([
      "--dangerously-skip-permissions",
      "--resume",
      "s1",
    ]);
    expect(claude.buildArgs({ mcpServers: MCP }, undefined, { mcpConfigPath: "/f.json" })).toEqual([
      "--mcp-config",
      "/f.json",
      "--strict-mcp-config",
    ]);
  });

  test("readonly with MCP servers but no allowed tools denies every tool", () => {
    expect(
      claude.buildArgs({ mode: "readonly", mcpServers: MCP }, undefined, { mcpConfigPath: "/f" }),
    ).toEqual([
      "--permission-mode",
      "dontAsk",
      "--tools",
      "",
      "--mcp-config",
      "/f",
      "--strict-mcp-config",
    ]);
  });

  test("mcpServers without a materialized config file fails", () => {
    expect(() => claude.buildArgs({ mcpServers: MCP })).toThrow(/buildHarnessInvocation/);
  });

  test("renders the --mcp-config file", () => {
    expect(JSON.parse(claude.renderMcpConfigFile(MCP))).toEqual({
      mcpServers: {
        devintern: {
          type: "stdio",
          command: "/usr/local/bin/devintern",
          args: ["mcp", "--workspace", "/home/u/.devintern"],
          env: { DEVINTERN_TOKEN: 'a"b' },
        },
      },
    });
  });
});

describe("argument snapshots: codex", () => {
  test("worker runs without the new options are unchanged", () => {
    const snapshot = Object.fromEntries(
      Object.entries(WORKER_RUNS).map(([name, options]) => [name, codex.buildArgs(options)]),
    );
    const network = [
      "-c",
      "sandbox_workspace_write.network_access=true",
      "-c",
      "features.network_proxy.enabled=true",
      "-c",
      "features.network_proxy.allow_local_binding=true",
      "-c",
      'features.network_proxy.domains={ "*" = "allow" }',
    ];
    expect(snapshot).toEqual({
      empty: ["exec", "--skip-git-repo-check"],
      skip: [
        "exec",
        "--skip-git-repo-check",
        "--sandbox",
        "workspace-write",
        "-c",
        'approval_policy="never"',
        ...network,
        "--model",
        "opus",
        "-c",
        'model_reasoning_effort="high"',
      ],
      readonly: [
        "exec",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-c",
        'approval_policy="never"',
      ],
      plan: [
        "exec",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-c",
        'approval_policy="never"',
      ],
      structured: [
        "exec",
        "--skip-git-repo-check",
        "--sandbox",
        "workspace-write",
        "-c",
        'approval_policy="never"',
        ...network,
        "--json",
      ],
    });
  });

  test("assistant-style run: --json, MCP overrides, resume subcommand last", () => {
    expect(codex.buildArgs({ ...ASSISTANT_RUN, mcpServers: MCP_NO_ENV })).toEqual([
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "-c",
      'approval_policy="never"',
      "--json",
      "-c",
      'mcp_servers.devintern.command="/usr/local/bin/devintern"',
      "-c",
      'mcp_servers.devintern.args=["mcp","--workspace","/home/u/.devintern"]',
      "resume",
      "ecab366b-313e-4d13-b413-57e6358f08ce",
    ]);
  });

  test("MCP server env never reaches the command line", () => {
    expect(() => assertRunFeaturesSupported(codex, ASSISTANT_RUN)).not.toThrow();
    const args = codex.buildArgs(ASSISTANT_RUN).join(" ");
    const env = ASSISTANT_RUN.mcpServers?.devintern?.env ?? {};
    expect(Object.keys(env).length).toBeGreaterThan(0);
    for (const value of Object.values(env)) {
      expect(args).not.toContain(value);
    }
    expect(args).toContain("env_vars=");
    expect(codex.buildEnv?.(ASSISTANT_RUN)).toEqual(env);
    expect(() => assertRunFeaturesSupported(claude, ASSISTANT_RUN)).not.toThrow();
  });

  test("MCP overrides omit an empty env", () => {
    expect(buildCodexMcpArgs({ s: { command: "x", args: [] } })).toEqual([
      "-c",
      'mcp_servers.s.command="x"',
      "-c",
      "mcp_servers.s.args=[]",
    ]);
  });
});

describe("buildHarnessInvocation with mcpServers", () => {
  test("writes a private config file for claude-code and removes it on cleanup", async () => {
    const invocation = await buildHarnessInvocation(claude, "/nonexistent/claude", ASSISTANT_RUN);
    const path = invocation.args[invocation.args.indexOf("--mcp-config") + 1];
    expect(path).toBeDefined();
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8")).mcpServers.devintern.command).toBe(
      "/usr/local/bin/devintern",
    );
    invocation.cleanup?.();
    invocation.cleanup?.();
    expect(existsSync(path)).toBe(false);
  });

  test("codex needs no file and no cleanup", async () => {
    const invocation = await buildHarnessInvocation(codex, "/nonexistent/codex", {
      ...ASSISTANT_RUN,
      mcpServers: MCP_NO_ENV,
    });
    expect(invocation.cleanup).toBeUndefined();
  });

  test("no cleanup when no MCP servers are requested", async () => {
    const invocation = await buildHarnessInvocation(claude, "/nonexistent/claude", {});
    expect(invocation).toEqual({ args: [], env: undefined });
  });
});

describe("capability checks", () => {
  // Built-in classes, not the global registry (other test files register fakes).
  const builtIns: AgentHarness[] = [
    new AntigravityHarness(),
    claude,
    new ClineHarness(),
    codex,
    new CursorHarness(),
    new DeepSeekHarness(),
    new GooseHarness(),
    new GrokHarness(),
    new KiloCodeHarness(),
    new KimiHarness(),
    new MuseHarness(),
    new OpencodeHarness(),
    new PiHarness(),
    new QwenCodeHarness(),
    new ReasonixHarness(),
  ];
  const others = builtIns.filter((h) => h.name !== "claude-code" && h.name !== "codex");

  test("other harnesses report no stream events, resume or MCP config", () => {
    expect(others.length).toBeGreaterThan(0);
    for (const harness of others) {
      expect(harness.supportsStreamEvents === true).toBe(false);
      expect(harness.supportsResume === true).toBe(false);
      expect(harness.supportsMcpConfig === true).toBe(false);
      expect(supportsAssistant(harness)).toBe(false);
    }
  });

  test("other harnesses fail closed with a typed error", () => {
    const [harness] = others;
    for (const [options, feature] of [
      [{ streamEvents: true }, "streamEvents"],
      [{ resumeSessionId: "s1" }, "resume"],
      [{ mcpServers: MCP }, "mcpConfig"],
    ] as const) {
      const error = (() => {
        try {
          assertRunFeaturesSupported(harness, options);
        } catch (caught) {
          return caught;
        }
        return undefined;
      })();
      expect(error).toBeInstanceOf(UnsupportedHarnessFeatureError);
      expect((error as UnsupportedHarnessFeatureError).feature).toBe(feature);
    }
  });

  test("buildHarnessInvocation fails closed too", async () => {
    const [harness] = others;
    await expect(
      buildHarnessInvocation(harness, "/nonexistent/x", { streamEvents: true }),
    ).rejects.toBeInstanceOf(UnsupportedHarnessFeatureError);
  });

  test("rejects conflicting or malformed options", () => {
    expect(() =>
      assertRunFeaturesSupported(claude, { streamEvents: true, structuredOutput: true }),
    ).toThrow(InvalidRunOptionsError);
    expect(() => assertRunFeaturesSupported(claude, { resumeSessionId: "--help" })).toThrow(
      InvalidRunOptionsError,
    );
    expect(() =>
      assertRunFeaturesSupported(codex, { mcpServers: { "bad.name": MCP.devintern } }),
    ).toThrow(InvalidRunOptionsError);
  });

  test("claude-code and codex support the assistant", () => {
    expect(supportsAssistant(claude)).toBe(true);
    expect(supportsAssistant(codex)).toBe(true);
    expect(listAssistantHarnessNames(builtIns)).toEqual(["claude-code", "codex"]);
  });

  test("supportsAssistant does not require readonly mode", () => {
    const fake: AgentHarness = {
      name: "fake",
      displayName: "Fake",
      defaultPath: "fake",
      supportsStreamEvents: true,
      supportsResume: true,
      supportsMcpConfig: true,
      buildArgs: () => [],
    };
    expect(supportsAssistant(fake)).toBe(true);
    expect(supportsAssistant({ ...fake, supportsResume: false })).toBe(false);
    expect(supportsAssistant({ ...fake, supportsMcpConfig: false })).toBe(false);
    expect(supportsAssistant({ ...fake, supportsStreamEvents: false })).toBe(false);
  });
});
