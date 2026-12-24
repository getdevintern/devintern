import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";

import { getHarness } from "@devintern/agent-harness";

import { createHarnessTurnLauncher } from "../src/lib/assistant/harness-turn";

const ENV_KEYS = [
  "PATH",
  "AGENT_HARNESS",
  "AGENT_CLI_PATH",
  "CLAUDE_CLI_PATH",
  "CLAUDE_CODE_CLI_PATH",
  "CODEX_CLI_PATH",
];

describe("assistant and supervisor turn CLI path", () => {
  const saved = new Map<string, string | undefined>();
  let dir: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved.set(key, process.env[key]);
    for (const key of ENV_KEYS) if (key !== "PATH") delete process.env[key];
    dir = mkdtempSync(join(tmpdir(), "turn-cli-path-"));
    process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;
  });

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function stub(name: string): string {
    const path = join(dir, name);
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
    return path;
  }

  /** The executable a turn of `harnessName` would spawn. */
  async function spawnedPath(harnessName: string): Promise<string | undefined> {
    let path: string | undefined;
    const launch = createHarnessTurnLauncher({
      getSandbox: async () => null,
      configuredSandbox: () => "none",
      spawnAgent: async (options) => {
        path = options.resolvedPath;
        throw new Error("spawn stub");
      },
    });
    await expect(
      launch({
        harness: getHarness(harnessName)!,
        prompt: "hi",
        workspaceDir: dir,
        cwd: dir,
        policy: {},
        allowUnsandboxed: true,
        onEvent: () => {},
      }),
    ).rejects.toThrow("spawn stub");
    return path;
  }

  test("the chain's first harness uses AGENT_CLI_PATH over its own path variable", async () => {
    process.env.AGENT_HARNESS = "codex,claude-code";
    process.env.AGENT_CLI_PATH = stub("global-cli");
    process.env.CODEX_CLI_PATH = stub("codex-cli");
    expect(await spawnedPath("codex")).toBe(join(dir, "global-cli"));
  });

  test("any other harness ignores AGENT_CLI_PATH", async () => {
    process.env.AGENT_HARNESS = "codex,claude-code";
    process.env.AGENT_CLI_PATH = stub("global-cli");
    stub("claude");
    expect(await spawnedPath("claude-code")).toBe(join(dir, "claude"));
  });

  test("<HARNESS>_CLI_PATH applies to a non-primary and an unoverridden primary", async () => {
    process.env.AGENT_HARNESS = "claude-code,codex";
    process.env.CLAUDE_CODE_CLI_PATH = stub("claude-own");
    process.env.CODEX_CLI_PATH = stub("codex-own");
    expect(await spawnedPath("claude-code")).toBe(join(dir, "claude-own"));
    process.env.AGENT_CLI_PATH = stub("global-cli");
    expect(await spawnedPath("codex")).toBe(join(dir, "codex-own"));
  });

  test("nothing set runs the default command", async () => {
    stub("claude");
    expect(await spawnedPath("claude-code")).toBe(join(dir, "claude"));
  });

  test("the workspace .env decides the primary and its path, as for worker tasks", async () => {
    process.env.AGENT_HARNESS = "claude-code";
    process.env.AGENT_CLI_PATH = stub("process-cli");
    writeFileSync(
      join(dir, ".env"),
      `AGENT_HARNESS=codex\nAGENT_CLI_PATH=${stub("workspace-cli")}\n`,
    );
    stub("claude");
    expect(await spawnedPath("codex")).toBe(join(dir, "workspace-cli"));
    expect(await spawnedPath("claude-code")).toBe(join(dir, "claude"));
  });
});
