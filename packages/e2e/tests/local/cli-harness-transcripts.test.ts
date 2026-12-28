/**
 * Agent transcripts under `<workspace>/logs/harness/` and the settings that turn
 * them off or bound them, on one-shot runs with a single agent invocation.
 */

import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS, checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";

const cliTest = test.skipIf(!existsSync(cliPath));
const MIB = 1024 * 1024;

/** Prints on both streams, optionally a large body, then acts as the fixture agent. */
const AGENT = `#!/usr/bin/env bun
import { writeSync } from "node:fs";
if (process.argv[2] !== "auth") {
  const line = "x".repeat(99) + "\\n";
  console.error("first-" + process.env.E2E_SAID);
  for (let sent = 0; sent < Number(process.env.E2E_FILL_BYTES ?? 0); sent += line.length) {
    writeSync(1, line);
  }
  console.log("last-" + process.env.E2E_SAID);
}
await import("./fake-agent.ts");
`;

interface TranscriptRun {
  run: FixtureWorkspace;
  /** Transcript directory. */
  dir: string;
  /** Random text the agent prints as `first-…` on stderr and `last-…` on stdout. */
  said: string;
}

/** Run one task and hand the fixture to `check` before it is removed. */
async function withRun(
  env: Record<string, string>,
  check: (result: TranscriptRun) => void,
  seed: (dir: string) => void = () => {},
): Promise<void> {
  const run = new FixtureWorkspace();
  const proxy = await startRecordingProxy();
  try {
    const remote = join(run.root, "remote.git");
    const token = `e2e+${crypto.randomUUID()}/=`;
    const said = crypto.randomUUID();
    await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
    await run.prepare(remote, token, {});
    renameSync(join(run.root, "bin/agent.ts"), join(run.root, "bin/fake-agent.ts"));
    writeFileSync(join(run.root, "bin/agent.ts"), AGENT, { mode: 0o700 });
    const dir = join(run.root, "workspace/logs/harness");
    seed(dir);
    Object.assign(run.env, proxyEnvironment(proxy.url), { E2E_SAID: said, ...env });
    const result = await run.runTask();
    expect(result.exitCode, result.stderr).toBe(0);
    // The run did its work and the agent's whole output reached the CLI.
    expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
    expect(result.stdout.includes(`last-${said}`)).toBe(true);
    const output = result.stdout + result.stderr;
    expect(output.includes(token) || output.includes(encodeURIComponent(token))).toBe(false);
    expect(proxy.requests()).toEqual([]);
    check({ run, dir, said });
  } finally {
    try {
      await proxy.close();
    } finally {
      run.dispose();
    }
  }
}

/** Files under the workspace home that hold the agent's output. */
function workspaceFilesWith(run: FixtureWorkspace, text: string): string[] {
  const root = join(run.root, "workspace");
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));
}

cliTest(
  "a run writes one private transcript with the agent's output",
  async () => {
    await withRun({}, ({ run, dir, said }) => {
      const names = readdirSync(dir);
      expect(names).toHaveLength(1);
      const path = join(dir, names[0]!);
      expect(names[0]).toContain(run.taskKey);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const text = readFileSync(path, "utf8");
      expect(text).toContain(`taskKey: ${run.taskKey}\n`);
      expect(text).toContain("harness: claude-code\n");
      expect(text).toContain(`first-${said}\n`);
      expect(text).toContain(`last-${said}\n`);
      expect(text).toContain("\nexitCode: 0\n");
      expect(text).not.toContain("truncated");
      expect(workspaceFilesWith(run, said)).toEqual([path]);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "DEVINTERN_HARNESS_LOGS=0 writes no transcript",
  async () => {
    await withRun({ DEVINTERN_HARNESS_LOGS: "0" }, ({ run, dir, said }) => {
      expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
      expect(workspaceFilesWith(run, said)).toEqual([]);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "a transcript over DEVINTERN_HARNESS_LOG_MAX_FILE_MB is cut at the limit",
  async () => {
    const env = { DEVINTERN_HARNESS_LOG_MAX_FILE_MB: "1", E2E_FILL_BYTES: String(1.5 * MIB) };
    await withRun(env, ({ dir, said }) => {
      const names = readdirSync(dir);
      expect(names).toHaveLength(1);
      const text = readFileSync(join(dir, names[0]!), "utf8");
      const start = text.indexOf("=== transcript ===\n") + "=== transcript ===\n".length;
      const end = text.indexOf("\n[harness log truncated at ");
      expect(end).toBeGreaterThan(start);
      expect(Buffer.byteLength(text.slice(start, end))).toBe(MIB);
      expect(text.includes(`first-${said}`)).toBe(true);
      expect(text.includes(`last-${said}`)).toBe(false);
      // How the run ended is still recorded after the cut.
      expect(text.slice(end)).toContain("\nexitCode: 0\n");
      expect(text.slice(end)).toContain("\ntruncated: true\n");
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "DEVINTERN_HARNESS_LOG_MAX_FILES removes the oldest transcripts and nothing else",
  async () => {
    // Oldest first, one hour apart, all well inside the retention window.
    const old = [5, 4, 3, 2].map((hours) => {
      const at = new Date(Date.now() - hours * 3_600_000);
      const stamp = at.toISOString().replace(/[-:.]/g, "");
      return { at, name: `${stamp}__task__run${9 - hours}__old-${hours}__run__1__abcdef.log` };
    });
    const seed = (dir: string) => {
      mkdirSync(join(dir, "kept-folder"), { recursive: true });
      for (const { name, at } of old) {
        writeFileSync(join(dir, name), "old transcript\n");
        utimesSync(join(dir, name), at, at);
      }
      // Older than every transcript, so only its type can save it.
      writeFileSync(join(dir, "notes.txt"), "not a transcript\n");
      const older = new Date(Date.now() - 10 * 3_600_000);
      utimesSync(join(dir, "notes.txt"), older, older);
    };
    await withRun(
      { DEVINTERN_HARNESS_LOG_MAX_FILES: "2" },
      ({ run, dir, said }) => {
        const names = readdirSync(dir);
        expect(names).not.toContain(old[0]!.name);
        expect(names).not.toContain(old[1]!.name);
        // old[2] is left out on purpose: the limit is applied before the run's own
        // transcript is added, so it survives today although 2 is the maximum.
        expect(names).toContain(old[3]!.name);
        expect(names).toContain("notes.txt");
        expect(names).toContain("kept-folder");
        expect(names.filter((name) => name.includes(run.taskKey))).toHaveLength(1);
        expect(workspaceFilesWith(run, said)).toHaveLength(1);
      },
      seed,
    );
  },
  AGENT_TEST_TIMEOUT_MS,
);
