import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { runTempParent } from "../src/run-temp-dir.js";
import { isPathWithin } from "../src/sandbox/bun-env.js";
import { NativeSandboxProvider } from "../src/sandbox/providers/native.js";
import { NonoSandboxProvider } from "../src/sandbox/providers/nono.js";
import type { ResolvedSandbox, SandboxPolicy, SandboxProvider } from "../src/sandbox/types.js";
import { buildDefaultSandboxPolicy, spawnAgent } from "../src/spawn-agent.js";
import type { SpawnedAgent } from "../src/spawn-agent.js";

/**
 * Fake agent: creates a scratch directory the way the prompts ask for, prints
 * its path, reads another run's path, tries to delete it, then waits. It uses
 * system tools only: an `rm` wrapper earlier on PATH may not start in a sandbox.
 */
const AGENT = `
PATH=/usr/bin:/bin
s=$(mktemp -d "\${TMPDIR:-/tmp}/devintern-scratch.XXXXXX") || exit 9
echo keep > "$s/log" || exit 8
echo "scratch $s"
read other
rm -rf "$other"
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
const originalWritable = process.env.AGENT_SANDBOX_WRITABLE_PATHS;
beforeEach(() => {
  delete process.env.AGENT_SANDBOX_WRITABLE_PATHS;
  work = mkdtempSync(join(tmpdir(), "run-temp-work-"));
});
afterEach(() => {
  if (originalWritable === undefined) delete process.env.AGENT_SANDBOX_WRITABLE_PATHS;
  else process.env.AGENT_SANDBOX_WRITABLE_PATHS = originalWritable;
  rmSync(work, { recursive: true, force: true });
});

describe("per-run temp directory", () => {
  test("concurrent runs get separate directories, each removed when its run ends", async () => {
    const policies: SandboxPolicy[] = [];
    const [a, b] = await Promise.all([
      startRun(work, recordingSandbox(policies)),
      startRun(work, recordingSandbox(policies)),
    ]);
    const [tempA, tempB] = [dirname(a.scratch), dirname(b.scratch)];
    expect(tempA).not.toBe(tempB);
    expect(statSync(tempA).mode & 0o777).toBe(0o700);

    // No run may write a directory that contains the other run's scratch files.
    for (const [temp, other] of [
      [tempA, b.scratch],
      [tempB, a.scratch],
    ] as const) {
      const policy = policies.find((candidate) => candidate.tempDir === temp);
      expect(policy?.writablePaths).toContain(temp);
      expect(isPathWithin(other, policy?.writablePaths ?? [])).toBe(false);
    }

    a.send("");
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
        temp = policy.tempDir;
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
    if (process.platform !== "darwin") expect(result.stdout.trim(), result.stderr).toBe("1");
    const runDirs = readdirSync(work).filter((name) => name.startsWith("devintern-run-tmp-"));
    expect(runDirs).toEqual([]);
  });

  test("the shared temp directory stays readable, and AGENT_SANDBOX_WRITABLE_PATHS can grant it", () => {
    const scope = process.platform === "darwin" ? dirname(tmpdir()) : tmpdir();
    const temp = join(runTempParent(), "devintern-run-tmp-x");
    const policy = buildDefaultSandboxPolicy("/work", temp);
    expect(policy.readablePaths).toEqual([scope]);
    expect(policy.writablePaths.includes(scope)).toBe(process.platform === "darwin");

    process.env.AGENT_SANDBOX_WRITABLE_PATHS = "/tmp";
    expect(buildDefaultSandboxPolicy("/work", temp).writablePaths).toContain("/tmp");
  });
});

describe("providers with a private temp directory", () => {
  const policy = (): SandboxPolicy => ({
    ...buildDefaultSandboxPolicy(work, join(work, "tmp")),
    env: { PATH: process.env.PATH },
  });

  test("native codex: drops workspace-write's own /tmp grant", () => {
    const wrap = (p: SandboxPolicy) =>
      new NativeSandboxProvider().wrapCommand("/usr/bin/codex", [], { ...p, harnessName: "codex" })
        .args;
    const flag = "sandbox_workspace_write.exclude_slash_tmp=true";
    expect(wrap(policy())).toContain(flag);
    expect(wrap({ ...policy(), tempDir: undefined })).not.toContain(flag);
  });

  test("native claude-code: grants the browser socket directory it hands out", async () => {
    const wrapped = new NativeSandboxProvider().wrapCommand("/usr/bin/claude", [], policy());
    try {
      const settings = JSON.parse(readFileSync(wrapped.args.at(-1)!, "utf8"));
      const { allowWrite } = settings.sandbox.filesystem;
      expect(allowWrite).toContain(join(work, "tmp"));
      if (process.platform !== "linux") return;
      expect(allowWrite).not.toContain(tmpdir());
      const sockets = wrapped.env!.AGENT_BROWSER_SOCKET_DIR!;
      expect(allowWrite).toContain(sockets);
      expect(existsSync(sockets)).toBe(true);
    } finally {
      await wrapped.cleanup?.();
    }
  });

  /** A home outside /tmp: nono refuses credential denies below its /tmp read grant. */
  const homeParent = join(import.meta.dir, "..", "node_modules", ".cache");

  /** Why the kernel test cannot run here, if it cannot. */
  function nonoSkipReason(): string | undefined {
    if (process.platform !== "linux") return "only the Linux profile withholds /tmp";
    if (process.env.NONO_CAP_FILE) return "already inside nono";
    if (isPathWithin(homeParent, ["/tmp", tmpdir()])) return "the checkout is in the temp dir";
    if (spawnSync("nono", ["--version"], { timeout: 10_000 }).status !== 0) return "no nono";
    return undefined;
  }

  const skip = nonoSkipReason();
  test.skipIf(skip !== undefined)(
    `nono: one run cannot delete the other's scratch directory${skip ? ` [skipped: ${skip}]` : ""}`,
    async () => {
      mkdirSync(homeParent, { recursive: true });
      const home = mkdtempSync(join(homeParent, "nono-home-"));
      const keys = ["HOME", "XDG_STATE_HOME", "AGENT_SANDBOX_NONO_PROFILE"] as const;
      const saved = keys.map((key) => [key, process.env[key]] as const);
      process.env.HOME = home;
      process.env.XDG_STATE_HOME = join(home, ".local", "state");
      delete process.env.AGENT_SANDBOX_NONO_PROFILE;
      const runs: FakeRun[] = [];
      try {
        // grok has no pack profile, so only DevIntern's own profile applies.
        const nono = () => resolved(new NonoSandboxProvider(process.env), "grok");
        const a = await startRun(work, nono());
        runs.push(a);
        const b = await startRun(work, nono());
        runs.push(b);

        a.send(b.scratch);
        await a.waitFor("tried");
        expect(readFileSync(join(b.scratch, "log"), "utf8")).toBe("keep\n");

        // Its own directory is deletable, so the denial above is not vacuous.
        b.send(b.scratch);
        await b.waitFor("tried");
        expect(existsSync(b.scratch)).toBe(false);
        expect(existsSync(a.scratch)).toBe(true);

        for (const run of runs) run.send("");
        await Promise.all(runs.map((run) => run.closed));
        for (const run of runs) {
          await run.spawned.cleanup();
          expect(existsSync(dirname(run.scratch))).toBe(false);
        }
      } finally {
        for (const run of runs) {
          run.spawned.child.kill("SIGKILL");
          await run.spawned.cleanup();
        }
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        rmSync(home, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
