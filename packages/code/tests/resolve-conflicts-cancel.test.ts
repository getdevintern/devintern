/**
 * The resolver child starts its agent with `spawnReapable`, in a process group
 * of its own. Stopping the resolver has to stop that group too.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { runResolveConflictsViaCli } from "../src/lib/acquirers/review-cli";

const REAPER = join(import.meta.dir, "../../agent-harness/src/process-reaper.ts");

// A resolver that starts a long-running "agent" and waits on it.
const RESOLVER_SCRIPT = `
import { renameSync, writeFileSync } from "node:fs";
import { spawnReapable } from ${JSON.stringify(REAPER)};

const agent = spawnReapable("sleep", ["60"], { stdio: "ignore" });
writeFileSync(process.env.AGENT_PID_FILE + ".tmp", String(agent.pid));
renameSync(process.env.AGENT_PID_FILE + ".tmp", process.env.AGENT_PID_FILE);
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === "win32")("stopping a resolve-conflicts subprocess", () => {
  let dir: string;
  let entrypoint: string;
  let pidFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "resolve-cancel-"));
    entrypoint = join(dir, "resolver.ts");
    pidFile = join(dir, "agent.pid");
    writeFileSync(entrypoint, RESOLVER_SCRIPT);
  });

  afterEach(() => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function run(extra: { signal?: AbortSignal; timeoutMs?: number }) {
    return runResolveConflictsViaCli("acme/widgets", 7, {
      entrypoint,
      outputStdio: "ignore",
      env: { ...process.env, AGENT_PID_FILE: pidFile },
      ...extra,
    });
  }

  async function agentPid(): Promise<number> {
    const deadline = Date.now() + 10_000;
    while (!existsSync(pidFile)) {
      if (Date.now() > deadline) throw new Error("the fake agent never started");
      await Bun.sleep(20);
    }
    return Number(readFileSync(pidFile, "utf8"));
  }

  test("an abort stops the agent before the run settles", async () => {
    const cancel = new AbortController();
    const pending = run({ signal: cancel.signal });
    const pid = await agentPid();
    expect(alive(pid)).toBe(true);

    cancel.abort();

    expect(await pending).toEqual({ outcome: "failed", message: "resolver cancelled" });
    expect(alive(pid)).toBe(false);
  }, 20_000);

  test("a merge reported before the abort is not rewritten as cancelled", async () => {
    const record = { outcome: "resolved", message: "pushed" } as const;
    writeFileSync(
      entrypoint,
      `import { writeSync } from "node:fs";
writeSync(3, ${JSON.stringify(`${JSON.stringify(record)}\n`)});
${RESOLVER_SCRIPT}`,
    );
    const cancel = new AbortController();
    const pending = run({ signal: cancel.signal });
    await agentPid();

    cancel.abort();

    expect(await pending).toEqual(record);
  }, 20_000);

  test("a timeout stops the agent too", async () => {
    const pending = run({ timeoutMs: 2_000 });
    const pid = await agentPid();

    expect((await pending).message).toContain("timed out");
    expect(alive(pid)).toBe(false);
  }, 20_000);
});
