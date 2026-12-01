/**
 * `AGENT_SANDBOX=auto` across a real worker `AGENT_HARNESS` failover chain.
 *
 * The doctor tests in `sandbox.test.ts` prove what `auto` would pick per
 * harness. This suite drives the real built `devintern worker` with
 * `AGENT_HARNESS=claude-code,opencode`, every harness CLI a local recording
 * stub, and checks that the spawns match that promise:
 *
 * - claude-code runs under the native provider (its argv carries
 *   `--settings <file>` whose `sandbox.enabled` is true, and no nono marker),
 *   reports a usage limit, and the worker fails over;
 * - opencode completes the task (the stub hands off to the deterministic fake
 *   agent) under nono when nono is on `PATH`, or unsandboxed with the
 *   documented `auto` warning when nono is removed from `PATH`;
 * - a ready stub `sbx` (docker) is only ever probed, never used to wrap;
 * - `devintern sandbox` in the same environment names the same decisions.
 *
 * No real agent CLI, account, model call, or network access is involved.
 */

import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { ONE_HOUR_RESET } from "../../helpers/harness-stubs";
import {
  createSandboxHome,
  isAtOrBelow,
  nonoPath,
  pathWithoutProvider,
  runtimeBinDir,
  stubExecutable,
} from "../../helpers/sandbox";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliMissing = existsSync(cliPath)
  ? undefined
  : "built CLI missing (run `bun run --filter @getdevintern/code build`)";

/**
 * Why a real nono sandbox cannot start here, or undefined when it can.
 *
 * Checks, in order: nono on `PATH`; an enclosing nono sandbox (nono cannot
 * nest, and the worker's allowlisted env would hide the marker from the CLI's
 * inheritance check); a fixture base outside the OS temp dir; and finally a
 * real `nono run -- true` with an isolated home, which catches any other
 * outer sandbox that denies nono its session state.
 */
function nonoSkipReason(): string | undefined {
  if (cliMissing) return cliMissing;
  if (process.platform === "win32") return "nono is not supported on Windows";
  const nono = nonoPath();
  if (!nono) return "nono is not installed on PATH";
  if (process.env.NONO_CAP_FILE) {
    return "this test process already runs inside a nono sandbox, and nono cannot nest";
  }
  const home = createSandboxHome("devintern-e2e-nono-start-probe-");
  try {
    if (isAtOrBelow(realpathSync(home), realpathSync(tmpdir()))) {
      return "no writable fixture base outside the OS temp dir (nono refuses a HOME under /tmp)";
    }
    const work = join(home, "work");
    mkdirSync(work, { recursive: true });
    const probe = Bun.spawnSync([nono, "run", "--allow", work, "--", "true"], {
      cwd: work,
      env: { PATH: process.env.PATH ?? "", HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (probe.exitCode !== 0) {
      const detail = `${probe.stderr.toString()}\n${probe.stdout.toString()}`
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1);
      return `nono cannot start a sandbox on this host (outer sandbox?): ${detail ?? "no output"}`;
    }
    return undefined;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const nonoSkip = nonoSkipReason();
if (nonoSkip && !cliMissing) {
  console.warn(`Skipping the auto-chain worker test with nono: ${nonoSkip}`);
}

/** One recorded harness spawn. */
interface Spawn {
  kind: "version" | "run";
  /** `NONO_CAP_FILE` pointed at an existing file (nono's marker). */
  nono: boolean;
  /** argv carried `--settings <file>` (claude-code's native sandbox). */
  settings: boolean;
  /** That settings file enabled Claude Code's sandbox. */
  sandboxEnabled: boolean;
}

/**
 * Shell stub that appends one `key=value` line per spawn: whether it is the
 * `--version` probe, whether nono's marker is set, and whether the argv
 * carries a native sandbox settings file. `--version` answers like a real CLI;
 * any other spawn runs `rest`.
 */
function recordingStub(log: string, rest: string[]): string {
  return [
    "#!/bin/sh",
    'settings=""',
    'prev=""',
    'for arg in "$@"; do',
    '  if [ "$prev" = "--settings" ]; then settings="$arg"; fi',
    '  prev="$arg"',
    "done",
    "enabled=no",
    'if [ -n "$settings" ] && grep -Eq \'"enabled": *true\' "$settings" 2>/dev/null; then enabled=yes; fi',
    "nono=no",
    'if [ -n "${NONO_CAP_FILE:-}" ] && [ -f "$NONO_CAP_FILE" ]; then nono=yes; fi',
    "kind=run",
    'if [ "${1:-}" = "--version" ]; then kind=version; fi',
    `printf 'kind=%s nono=%s settings=%s sandbox=%s\\n' "$kind" "$nono" "\${settings:+yes}" "$enabled" >> "${log}"`,
    'if [ "$kind" = version ]; then echo "1.0.0"; exit 0; fi',
    ...rest,
    "",
  ].join("\n");
}

/** Parse a stub's spawn log. */
function spawns(log: string): Spawn[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const field = (key: string) => new RegExp(`${key}=(\\S*)`).exec(line)?.[1] ?? "";
      return {
        kind: field("kind") === "version" ? "version" : "run",
        nono: field("nono") === "yes",
        settings: field("settings") === "yes",
        sandboxEnabled: field("sandbox") === "yes",
      };
    });
}

/** A `sbx` that detects as ready and logs every subcommand it is asked for. */
function sbxStub(log: string): string {
  return `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\necho "stub"\nexit 0\n`;
}

interface Scenario {
  worker: WorkerFixture;
  claudeLog: string;
  opencodeLog: string;
  sbxLog: string;
}

/**
 * Seed a worker whose chain is `claude-code,opencode` under `AGENT_SANDBOX=auto`.
 *
 * The fixture root sits outside the OS temp dir when possible (nono refuses a
 * HOME beneath its `/tmp` grant). Stubs and the fake agent live under `$HOME`
 * and the runtime/CLI are mirrored there, because nono's policy grants read on
 * top-level `$HOME` entries the way a real install keeps them. Logs the
 * sandboxed opencode stub writes go to the task output dir, which every
 * provider grants.
 *
 * @param withNono - Keep nono on PATH (true) or filter it out (false).
 */
async function prepareScenario(worker: WorkerFixture, withNono: boolean): Promise<Scenario> {
  await worker.prepare();
  const home = worker.env.HOME!;
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(dirname(realpathSync(process.execPath)), join(home, "e2e-bun-runtime"));
  symlinkSync(dirname(realpathSync(cliPath)), join(home, "e2e-devintern-cli"));
  const agent = join(bin, "agent.ts");
  copyFileSync(worker.env.AGENT_CLI_PATH!, agent);
  chmodSync(agent, 0o700);

  const outputDir = worker.env.DEVINTERN_OUTPUT_DIR!;
  mkdirSync(outputDir, { recursive: true });
  worker.env.E2E_AGENT_INVOCATIONS = join(outputDir, "agent-invocations.jsonl");
  worker.env.E2E_AGENT_TIMELINE = join(outputDir, "agent-timeline.jsonl");

  const claudeLog = join(outputDir, "claude-code-spawns.txt");
  const opencodeLog = join(outputDir, "opencode-spawns.txt");
  const sbxLog = join(worker.root, "sbx-invocations.txt");
  const claude = stubExecutable(
    bin,
    "claude",
    recordingStub(claudeLog, [
      "cat >&2 <<'E2E_USAGE_LIMIT'",
      "Claude usage limit reached",
      ONE_HOUR_RESET,
      "E2E_USAGE_LIMIT",
      "exit 1",
    ]),
  );
  const opencode = stubExecutable(
    bin,
    "opencode",
    recordingStub(opencodeLog, [`exec "${process.execPath}" "${agent}" "$@"`]),
  );

  // Provider stubs: a ready `sbx` (docker) that auto must never pick, and a
  // passing `bwrap` so native detection does not depend on the host's
  // user-namespace support.
  const providerBin = join(worker.root, "provider-bin");
  mkdirSync(providerBin, { recursive: true });
  stubExecutable(providerBin, "sbx", sbxStub(sbxLog));
  stubExecutable(providerBin, "bwrap", "#!/bin/sh\nexit 0\n");

  const base = [runtimeBinDir(), process.env.PATH ?? ""].join(delimiter);
  const path = [providerBin, withNono ? base : pathWithoutProvider("nono", base)].join(delimiter);
  if (!withNono && Bun.which("nono", { PATH: path })) {
    throw new Error(`test PATH still resolves nono: ${path}`);
  }

  delete worker.env.AGENT_CLI_PATH;
  Object.assign(worker.env, {
    PATH: path,
    AGENT_SANDBOX: "auto",
    AGENT_HARNESS: "claude-code,opencode",
    CLAUDE_CODE_CLI_PATH: claude,
    OPENCODE_CLI_PATH: opencode,
  });
  return { worker, claudeLog, opencodeLog, sbxLog };
}

/**
 * Fixture root outside the OS temp dir with a two-level-deep TMPDIR, so the
 * temp grant (on macOS its parent) never covers `$HOME`.
 */
function createWorker(prefix: string): WorkerFixture {
  const root = createSandboxHome(prefix);
  const temp = join(root, "tmp", "T");
  mkdirSync(temp, { recursive: true });
  return new WorkerFixture({ root, env: { TMPDIR: temp } });
}

/** Doctor output for the scenario's environment. */
async function doctor(worker: WorkerFixture): Promise<string> {
  const result = await worker.runCli(["sandbox"]);
  const text = `${result.stdout}\n${result.stderr}`;
  expect(result.exitCode, text).toBe(0);
  return text;
}

/** Shared doctor assertions: native for claude-code, docker never picked. */
function expectDoctorNativeForClaude(text: string): void {
  expect(text).toContain("Configured: AGENT_SANDBOX=auto");
  expect(text).toMatch(
    /claude-code\s+auto picks native — agent wrapped with Harness native sandbox/,
  );
  expect(text).toContain("AGENT_SANDBOX=auto would pick: native (for claude-code)");
  expect(text).not.toContain("auto picks docker");
  expect(text).not.toContain("would pick: docker");
}

/**
 * Run one task through the chain and assert the shared outcome: claude-code
 * spawned under native and limited, opencode completed, docker never wrapped.
 */
async function runChain(scenario: Scenario) {
  const { worker } = scenario;
  const task = await worker.addTask({
    title: "Auto sandbox across a failover chain",
    body: "Change the greeting to Hello, world! and run bun test.",
  });
  worker.start();
  await worker.waitForReady();
  const { task: settled, runs } = await worker.waitForSettled(task.id, 90_000);
  const diagnostics = () =>
    [
      `injected task #${task.id} settled as "${settled.status}": ${settled.message ?? ""}`,
      `runs: ${JSON.stringify(runs)}`,
      `claude-code spawns: ${JSON.stringify(spawns(scenario.claudeLog))}`,
      `opencode spawns: ${JSON.stringify(spawns(scenario.opencodeLog))}`,
      `sbx calls: ${existsSync(scenario.sbxLog) ? readFileSync(scenario.sbxLog, "utf8") : "none"}`,
      worker.tail(),
    ].join("\n");

  expect(settled.status, diagnostics()).toBe("done");
  expect(
    runs.map((run) => run.status),
    diagnostics(),
  ).toEqual(["deferred", "succeeded"]);
  expect(worker.logs, diagnostics()).toContain("claude-code hit a usage limit");
  expect(worker.logs, diagnostics()).toContain("failing over to opencode");
  expect(worker.logs, diagnostics()).toContain("🔒 Agent sandbox: Harness native sandbox");
  expect(worker.agentInvocations(), diagnostics()).toEqual([{ mode: "implement" }]);
  const branch = runs.find((run) => run.status === "succeeded")?.branch ?? "";
  expect(await worker.branchFile(branch, "src/greeting.ts"), diagnostics()).toBe(
    'export const greeting = "Hello, world!";',
  );

  // claude-code: its one agent run carried the native settings file with the
  // sandbox enabled, and never ran in nono. (Its `--version` readiness probes,
  // from the doctor and the worker preflight, are wrapped the same way, but
  // only the agent run is asserted.)
  const claude = spawns(scenario.claudeLog).filter((spawn) => spawn.kind === "run");
  expect(claude, diagnostics()).toHaveLength(1);
  expect(claude[0], diagnostics()).toMatchObject({
    settings: true,
    sandboxEnabled: true,
    nono: false,
  });

  // opencode ran the task exactly once and never got native's settings file.
  const opencodeSpawns = spawns(scenario.opencodeLog);
  const opencode = opencodeSpawns.filter((spawn) => spawn.kind === "run");
  expect(opencode, diagnostics()).toHaveLength(1);
  for (const spawn of opencodeSpawns) expect(spawn.settings, diagnostics()).toBe(false);

  // docker: detection may probe `sbx ls`/`sbx version`; it never created,
  // configured, or exec'd a sandbox.
  const sbxCalls = existsSync(scenario.sbxLog)
    ? readFileSync(scenario.sbxLog, "utf8").split("\n").filter(Boolean)
    : [];
  expect(
    sbxCalls.filter((call) => !/^(ls|version)\b/.test(call)),
    diagnostics(),
  ).toEqual([]);
  return { claude, opencode, diagnostics };
}

test.skipIf(nonoSkip !== undefined)(
  `an auto worker chain runs claude-code under native and fails over to opencode under nono${
    nonoSkip ? ` [skipped: ${nonoSkip}]` : ""
  }`,
  async () => {
    const worker = createWorker("devintern-e2e-sandbox-auto-chain-nono-");
    try {
      const scenario = await prepareScenario(worker, true);

      // The doctor promises native for claude-code and nono for opencode.
      const report = await doctor(worker);
      expectDoctorNativeForClaude(report);
      expect(report).toMatch(
        /opencode\s+auto picks nono — agent wrapped with nono \(kernel sandbox\)/,
      );
      expect(report).toContain("AGENT_SANDBOX=auto would pick: nono (for opencode)");
      expect(report).not.toContain("auto finds no usable provider");

      const { opencode, diagnostics } = await runChain(scenario);
      // The opencode agent run happened inside nono (its capability file was
      // set). The CLI's own `opencode --version` flag detection runs outside
      // any sandbox; the area file records that as an observation.
      expect(opencode[0]?.nono, diagnostics()).toBe(true);
      // The worker's startup readiness probe for opencode ran inside nono too.
      expect(
        spawns(scenario.opencodeLog).some((spawn) => spawn.kind === "version" && spawn.nono),
        diagnostics(),
      ).toBe(true);
      expect(worker.logs, diagnostics()).toContain("🔒 Agent sandbox: nono (kernel sandbox)");
      expect(worker.logs, diagnostics()).not.toContain("no sandbox provider available");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

test.skipIf(cliMissing !== undefined)(
  `an auto worker chain runs opencode unsandboxed with a warning when nono is off PATH${
    cliMissing ? ` [skipped: ${cliMissing}]` : ""
  }`,
  async () => {
    const worker = createWorker("devintern-e2e-sandbox-auto-chain-none-");
    try {
      const scenario = await prepareScenario(worker, false);

      const report = await doctor(worker);
      expectDoctorNativeForClaude(report);
      expect(report).toMatch(
        /opencode\s+auto finds no usable provider — the run proceeds unsandboxed with a warning/,
      );
      expect(report).toContain(
        "AGENT_SANDBOX=auto would run opencode unsandboxed (no available provider supports it).",
      );

      const { diagnostics } = await runChain(scenario);
      for (const spawn of spawns(scenario.opencodeLog)) {
        expect(spawn.nono, diagnostics()).toBe(false);
      }
      // The documented warning reaches the worker log; nothing claims nono.
      expect(worker.logs, diagnostics()).toContain(
        'AGENT_SANDBOX=auto: no sandbox provider available on this machine for the "opencode" harness — running the agent unsandboxed',
      );
      expect(worker.logs, diagnostics()).not.toContain("🔒 Agent sandbox: nono");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
