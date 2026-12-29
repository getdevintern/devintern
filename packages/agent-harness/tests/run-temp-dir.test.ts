import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";
import { isPathWithin } from "../src/sandbox/workspace-cache.js";
import type { ResolvedSandbox, SandboxPolicy, SandboxProvider } from "../src/sandbox/types.js";
import { spawnAgent } from "../src/spawn-agent.js";
import type { SpawnedAgent } from "../src/spawn-agent.js";

/**
 * Fake agent: creates a scratch directory the way the prompts ask for, prints
 * its path, reads the name of another run's directory, runs `rm -rf` on that
 * name under `$TMPDIR`, then waits.
 */
const AGENT = `
s=$(mktemp -d "\${TMPDIR:-/tmp}/devintern-scratch.XXXXXX") || exit 9
echo keep > "$s/log" || exit 8
echo "scratch $s"
read other
[ -z "$other" ] || rm -rf "$TMPDIR/$other"
echo "tried"
read finish
`;

interface FakeRun {
  spawned: SpawnedAgent;
  scratch: string;
  send: (line: string) => void;
  waitFor: (text: string) => Promise<string>;
  closed: Promise<number | null>;
}

async function startRun(cwd: string, sandbox?: ResolvedSandbox): Promise<FakeRun> {
  const spawned = await spawnAgent({
    resolvedPath: "/bin/sh",
    args: ["-c", AGENT],
    spawnOptions: {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    },
    sandbox,
  });
  let output = "";
  let ended = false;
  const { child } = spawned;
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const closed = new Promise<number | null>((resolve) =>
    child.on("close", (code) => {
      ended = true;
      resolve(code);
    }),
  );
  const waitFor = async (text: string): Promise<string> => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const line = output.split("\n").find((candidate) => candidate.startsWith(text));
      if (line) return line;
      if (ended || Date.now() > deadline) throw new Error(`no "${text}" in:\n${output}`);
      await Bun.sleep(10);
    }
  };
  const scratch = (await waitFor("scratch ")).slice("scratch ".length);
  return { spawned, scratch, waitFor, closed, send: (line) => child.stdin?.write(`${line}\n`) };
}

function resolved(provider: SandboxProvider, harnessName: string): ResolvedSandbox {
  return { provider, detection: { available: true }, harnessName };
}

/** Records the policy and runs the command unwrapped. */
function recordingSandbox(policies: SandboxPolicy[]): ResolvedSandbox {
  return resolved(
    {
      name: "recording",
      displayName: "recording",
      priority: 1,
      detect: async () => ({ available: true }),
      wrapCommand: (path, args, policy) => {
        policies.push(policy);
        return { path, args: [...args] };
      },
    },
    "claude-code",
  );
}

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "run-temp-work-"));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("per-run temp directory", () => {
  test("concurrent runs get separate directories, each removed when its run ends", async () => {
    const [a, b] = await Promise.all([startRun(work), startRun(work)]);
    const [tempA, tempB] = [dirname(a.scratch), dirname(b.scratch)];
    expect(tempA).not.toBe(tempB);
    expect(statSync(tempA).mode & 0o777).toBe(0o700);

    // Each run cleans up its own scratch directories through $TMPDIR, as the
    // agent on PR #1151 did, and names the other run's directory there.
    a.send(basename(b.scratch));
    await a.waitFor("tried");
    a.send("");
    expect(await a.closed).toBe(0);
    await a.spawned.cleanup();
    expect(existsSync(tempA)).toBe(false);
    expect(readFileSync(join(b.scratch, "log"), "utf8")).toBe("keep\n");

    b.send("");
    b.send("");
    await b.closed;
    await b.spawned.cleanup();
    expect(existsSync(tempB)).toBe(false);
    await b.spawned.cleanup(); // repeated by timeout paths
  });

  test("points every temp variable at the directory, also without a sandbox", async () => {
    const { child, cleanup } = await spawnAgent({
      resolvedPath: "/bin/sh",
      args: ["-c", 'echo "$TMPDIR|$TMP|$TEMP|$CLAUDE_CODE_TMPDIR|$KEPT"'],
      spawnOptions: {
        stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: process.env.PATH, TMPDIR: "/shared", KEPT: "yes" },
      },
    });
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await new Promise((resolve) => child.on("close", resolve));
    const [temp, ...rest] = out.trim().split("|");
    expect(dirname(temp!)).not.toBe("/shared");
    expect(rest).toEqual([temp, temp, temp, "yes"]);
    await cleanup();
    expect(existsSync(temp!)).toBe(false);
  });

  test("still runs the provider's cleanup, and removes the directory when wrapping fails", async () => {
    let released = 0;
    let temp: string | undefined;
    const provider: SandboxProvider = {
      name: "vm",
      displayName: "vm",
      priority: 1,
      detect: async () => ({ available: true }),
      wrapCommand: (_path, _args, policy) => {
        temp = policy.env?.TMPDIR;
        if (released > 0) throw new Error("wrap failed");
        return { path: "/bin/sh", args: ["-c", "exit 0"], cleanup: async () => void released++ };
      },
    };
    const options = { resolvedPath: "/bin/true", args: [], sandbox: resolved(provider, "codex") };
    const { child, cleanup } = await spawnAgent(options);
    await new Promise((resolve) => child.on("close", resolve));
    await cleanup();
    expect(released).toBe(1);
    expect(existsSync(temp!)).toBe(false);

    await expect(spawnAgent(options)).rejects.toThrow("wrap failed");
    expect(existsSync(temp!)).toBe(false);
  });

  test("a process that exits while its agent works removes the directory", () => {
    const module = join(import.meta.dir, "..", "src", "spawn-agent.ts");
    const script = `
      const { spawnAgent } = await import(${JSON.stringify(module)});
      await spawnAgent({ resolvedPath: "/bin/sleep", args: ["30"], spawnOptions: { stdio: "ignore" } });
      const left = require("fs").readdirSync(process.env.TMPDIR).filter((n) => n.startsWith("devintern-run-tmp-"));
      console.log(left.length);
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: work },
      timeout: 20_000,
    });
    expect(result.stdout.trim(), result.stderr).toBe("1");
    const runDirs = readdirSync(work).filter((name) => name.startsWith("devintern-run-tmp-"));
    expect(runDirs).toEqual([]);
  });

  test("the sandbox still grants the shared temp directory, for tools that hardcode /tmp", async () => {
    const policies: SandboxPolicy[] = [];
    const run = await startRun(work, recordingSandbox(policies));
    run.send("");
    run.send("");
    await run.closed;
    await run.spawned.cleanup();
    expect(isPathWithin(tmpdir(), policies[0]?.writablePaths ?? [])).toBe(true);
    // Providers decide overrides against the env that is spawned.
    expect(policies[0]?.env?.TMPDIR).toBe(dirname(run.scratch));
  });
});
