import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { buildHarnessInvocation, getHarness } from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";

import { buildWorkerInvocation, planWorkerMcp, withWorkerMcp } from "../src/lib/agent/worker-mcp";
import { workerMcpCheck } from "../src/lib/observability/worker-mcp-readiness";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { loadWorkerMcpServers, parseMcpServers } from "../src/lib/workspace/mcp-servers";
import type { WorkerMcpServer } from "../src/lib/workspace/mcp-servers";

const BASE = `
[defaults]
tracker = "jira"
task_query = "project = X"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
`;

const FIGMA = `
[mcp_servers.figma]
command = "npx"
args = ["-y", "figma-mcp"]
env = ["FIGMA_TOKEN"]
tools = ["get_design_context", "get_metadata"]
repos = ["web"]
`;

function problems(toml: string): string[] {
  try {
    parseWorkspaceConfig(BASE + toml);
    return [];
  } catch (error) {
    return (error as { problems: string[] }).problems;
  }
}

describe("[mcp_servers] parsing", () => {
  test("parses a server with env by reference and a repo scope", () => {
    const config = parseWorkspaceConfig(BASE + FIGMA);
    expect(config.mcpServers).toEqual([
      {
        name: "figma",
        command: "npx",
        args: ["-y", "figma-mcp"],
        env: ["FIGMA_TOKEN"],
        tools: ["get_design_context", "get_metadata"],
        repos: ["web"],
      },
    ]);
  });

  test("allow_all_tools is an explicit opt-in", () => {
    const config = parseWorkspaceConfig(
      BASE + '[mcp_servers.docs]\ncommand = "docs-mcp"\nallow_all_tools = true\n',
    );
    expect(config.mcpServers?.[0]).toMatchObject({ tools: "all", repos: [], env: [], args: [] });
  });

  test("an empty or missing tools list is not an allow-all", () => {
    for (const body of ['command = "x"\ntools = []', 'command = "x"']) {
      const found = problems(`[mcp_servers.s]\n${body}\n`);
      expect(found.join("\n")).toContain("denied unless listed");
    }
    expect(problems('[mcp_servers.s]\ncommand = "x"\nallow_all_tools = false\n').join()).toContain(
      "denied unless listed",
    );
  });

  test("tools together with allow_all_tools is refused", () => {
    expect(
      problems('[mcp_servers.s]\ncommand = "x"\ntools = ["a"]\nallow_all_tools = true\n').join(),
    ).toContain("not both");
  });

  test("reports a bad name, missing command, unknown repo, env values and unknown keys", () => {
    expect(problems('[mcp_servers."bad name"]\ncommand = "x"\ntools = ["a"]\n').join()).toContain(
      "server names use",
    );
    expect(problems('[mcp_servers.a__b]\ncommand = "x"\ntools = ["a"]\n').join()).toContain(
      'no "__"',
    );
    expect(problems('[mcp_servers.s]\ntools = ["a"]\n').join()).toContain(
      "[mcp_servers.s].command is required",
    );
    expect(
      problems('[mcp_servers.s]\ncommand = "x"\ntools = ["a"]\nrepos = ["nope"]\n').join(),
    ).toContain('unknown repo "nope" (known: web, api)');
    const envValue = problems(
      '[mcp_servers.s]\ncommand = "x"\ntools = ["a"]\nenv = { T = "secret" }\n',
    );
    expect(envValue.join()).toContain("list of variable names, not values");
    expect(envValue.join()).not.toContain("secret");
    expect(
      problems('[mcp_servers.s]\ncommand = "x"\ntools = ["a"]\nenv = ["sk-live=abc"]\n').join(),
    ).toContain("is not a variable name");
    expect(problems('[mcp_servers.s]\ncommand = "x"\ntools = ["a"]\nbogus = 1\n').join()).toContain(
      "[mcp_servers.s].bogus is not supported",
    );
  });

  test("a config without the table has no servers and the [mcp] table is unaffected", () => {
    expect(
      parseWorkspaceConfig(BASE + "[mcp]\nallow_direct_delegation = false\n").mcpServers,
    ).toEqual([]);
  });

  test("parseMcpServers collects every problem", () => {
    const errors: string[] = [];
    parseMcpServers({ a: { tools: ["x"] }, b: { command: "x" } }, new Set(), errors);
    expect(errors.length).toBe(2);
  });
});

const figmaServer: WorkerMcpServer = {
  name: "figma",
  command: "npx",
  args: ["-y", "figma-mcp"],
  env: ["FIGMA_TOKEN"],
  tools: ["get_design_context", "get_metadata"],
  repos: ["web"],
};
const env = { FIGMA_TOKEN: "s3cret-value" };

function harness(name: string): AgentHarness {
  const found = getHarness(name);
  if (!found) throw new Error(`no harness ${name}`);
  return found;
}

describe("planWorkerMcp", () => {
  test("a repo inside the server's repos gets it, one outside gets none", () => {
    const inside = planWorkerMcp({
      harness: harness("claude-code"),
      declared: [figmaServer],
      repo: "web",
      env,
    });
    expect(Object.keys(inside.servers)).toEqual(["figma"]);
    expect(inside.servers.figma).toEqual({
      command: "npx",
      args: ["-y", "figma-mcp"],
      env: { FIGMA_TOKEN: "s3cret-value" },
      allowedTools: ["get_design_context", "get_metadata"],
    });
    const outside = planWorkerMcp({
      harness: harness("claude-code"),
      declared: [figmaServer],
      repo: "api",
      env,
    });
    expect(outside).toEqual({ servers: {}, skipped: [] });
    expect(
      planWorkerMcp({
        harness: harness("claude-code"),
        declared: [figmaServer],
        repo: undefined,
        env,
      }).servers,
    ).toEqual({});
  });

  test("a server without repos applies to every repo", () => {
    const plan = planWorkerMcp({
      harness: harness("claude-code"),
      declared: [{ ...figmaServer, repos: [] }],
      repo: "api",
      env,
    });
    expect(Object.keys(plan.servers)).toEqual(["figma"]);
  });

  test("an unsupported harness skips the server with a reason", () => {
    for (const name of ["goose", "opencode", "cursor"]) {
      const plan = planWorkerMcp({
        harness: harness(name),
        declared: [figmaServer],
        repo: "web",
        env,
      });
      expect(plan.servers).toEqual({});
      expect(plan.skipped).toHaveLength(1);
      expect(plan.skipped[0]!.server).toBe("figma");
      expect(plan.skipped[0]!.reason).toMatch(/cannot/);
    }
  });

  test("an unset env variable skips the server and never prints a value", () => {
    const plan = planWorkerMcp({
      harness: harness("claude-code"),
      declared: [figmaServer],
      repo: "web",
      env: { FIGMA_TOKEN: "" },
    });
    expect(plan.servers).toEqual({});
    expect(plan.skipped[0]!.reason).toBe('FIGMA_TOKEN is not set in the environment of repo "web"');
  });

  test("Docker Sandboxes skips, other providers keep the server", () => {
    const docker = planWorkerMcp({
      harness: harness("claude-code"),
      declared: [figmaServer],
      repo: "web",
      env,
      sandbox: "docker",
    });
    expect(docker.skipped[0]!.reason).toContain("Docker Sandboxes");
    for (const sandbox of ["native", "nono", "container", undefined]) {
      const plan = planWorkerMcp({
        harness: harness("claude-code"),
        declared: [figmaServer],
        repo: "web",
        env,
        sandbox,
      });
      expect(Object.keys(plan.servers)).toEqual(["figma"]);
    }
  });

  test("a read-only Claude Code run leaves servers out instead of losing its tools", () => {
    const plan = planWorkerMcp({
      harness: harness("claude-code"),
      declared: [figmaServer],
      repo: "web",
      env,
      mode: "readonly",
    });
    expect(plan.skipped[0]!.reason).toContain("read-only");
  });
});

describe("allow-list rendering per harness", () => {
  const plan = planWorkerMcp({
    harness: harness("claude-code"),
    declared: [figmaServer],
    repo: "web",
    env,
  });
  const options = { skipPermissions: true, mcpServers: plan.servers, keepUserMcpServers: true };

  test("claude-code: allow rules for exactly the listed tools, env only in the private file", async () => {
    const invocation = await buildHarnessInvocation(
      harness("claude-code"),
      "/nonexistent/claude",
      options,
    );
    try {
      const rules = invocation.args[invocation.args.indexOf("--allowedTools") + 1]!.split(
        ",",
      ).filter((rule) => rule.startsWith("mcp__"));
      expect(rules).toEqual(["mcp__figma__get_design_context", "mcp__figma__get_metadata"]);
      expect(invocation.args).not.toContain("--strict-mcp-config");
      expect(invocation.args.join(" ")).not.toContain("s3cret-value");
      expect(invocation.env).toBeUndefined();
    } finally {
      invocation.cleanup?.();
    }
  });

  test("codex: enabled_tools for the listed tools, env by name, value only in the env overlay", async () => {
    const invocation = await buildHarnessInvocation(
      harness("codex"),
      "/nonexistent/codex",
      options,
    );
    expect(invocation.args).toContain(
      'mcp_servers.figma.enabled_tools=["get_design_context","get_metadata"]',
    );
    expect(invocation.args).toContain('mcp_servers.figma.env_vars=["FIGMA_TOKEN"]');
    expect(invocation.args.join(" ")).not.toContain("s3cret-value");
    expect(invocation.env).toEqual({ FIGMA_TOKEN: "s3cret-value" });
  });
});

describe("worker runs read the workspace", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "worker-mcp-"));
    for (const key of ["DEVINTERN_WORKSPACE_DIR", "DEVINTERN_WORKSPACE_REPO", "FIGMA_TOKEN"]) {
      saved[key] = process.env[key];
    }
    process.env.DEVINTERN_WORKSPACE_DIR = dir;
    process.env.FIGMA_TOKEN = "s3cret-value";
    writeFileSync(join(dir, "workspace.toml"), BASE + FIGMA);
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("loadWorkerMcpServers reads the table and reports invalid entries", () => {
    const loaded = loadWorkerMcpServers(dir);
    expect(loaded.ok && loaded.servers.map((server) => server.name)).toEqual(["figma"]);
    writeFileSync(join(dir, "workspace.toml"), BASE + '[mcp_servers.s]\ncommand = "x"\n');
    const bad = loadWorkerMcpServers(dir);
    expect(bad.ok).toBe(false);
  });

  test("a run for a listed repo gets the server, one for another repo does not", async () => {
    process.env.DEVINTERN_WORKSPACE_REPO = "web";
    const claude = harness("claude-code");
    const got = await withWorkerMcp(claude, { skipPermissions: true });
    expect(Object.keys(got.mcpServers ?? {})).toEqual(["figma"]);
    expect(got.keepUserMcpServers).toBe(true);

    process.env.DEVINTERN_WORKSPACE_REPO = "api";
    expect((await withWorkerMcp(claude, { skipPermissions: true })).mcpServers).toBeUndefined();
    delete process.env.DEVINTERN_WORKSPACE_REPO;
    expect((await withWorkerMcp(claude, { skipPermissions: true })).mcpServers).toBeUndefined();
  });

  test("an unsupported harness proceeds without the server and says why", async () => {
    process.env.DEVINTERN_WORKSPACE_REPO = "web";
    const lines: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      const options = await withWorkerMcp(harness("goose"), { skipPermissions: true });
      expect(options.mcpServers).toBeUndefined();
    } finally {
      console.warn = warn;
    }
    expect(lines.join("\n")).toContain('MCP server "figma" left out of this run');
    expect(lines.join("\n")).not.toContain("s3cret-value");
  });

  test("buildWorkerInvocation removes the temp config file on cleanup", async () => {
    process.env.DEVINTERN_WORKSPACE_REPO = "web";
    const invocation = await buildWorkerInvocation(harness("claude-code"), "/nonexistent/claude", {
      skipPermissions: true,
    });
    const path = invocation.args[invocation.args.indexOf("--mcp-config") + 1]!;
    expect(await Bun.file(path).exists()).toBe(true);
    invocation.cleanup?.();
    expect(await Bun.file(path).exists()).toBe(false);
  });
});

describe("doctor row", () => {
  const config = parseWorkspaceConfig(BASE + FIGMA);
  const scope = (agentHarness: string, extra: Record<string, string> = {}) => [
    { repo: "web", env: { AGENT_HARNESS: agentHarness, ...extra }, layers: [] },
    { repo: "api", env: {}, layers: [] },
  ];

  test("no row without servers", () => {
    expect(
      workerMcpCheck({ repos: config.repos, mcpServers: [] }, scope("claude-code")),
    ).toBeUndefined();
  });

  test("reports an unset env variable and an unsupported harness", () => {
    const unset = workerMcpCheck(config, scope("claude-code"))!;
    expect(unset.status).toBe("warn");
    expect(unset.items?.join("\n")).toContain("FIGMA_TOKEN is not set");
    const ok = workerMcpCheck(config, scope("claude-code", { FIGMA_TOKEN: "x" }))!;
    expect(ok.status).toBe("ok");
    const goose = workerMcpCheck(config, scope("goose", { FIGMA_TOKEN: "x" }))!;
    expect(goose.status).toBe("warn");
    expect(goose.items?.join("\n")).toContain("cannot");
    expect(JSON.stringify(ok)).not.toContain('"x"');
  });
});
