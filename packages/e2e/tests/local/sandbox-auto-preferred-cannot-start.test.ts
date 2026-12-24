/**
 * `AGENT_SANDBOX=auto` when the provider it prefers is installed but cannot
 * start.
 *
 * nono detection only looks for `nono` on `PATH` (`--version` and `profile
 * show` are informational), so a broken nono still detects as available and
 * `auto` picks it for a harness native cannot wrap. This suite puts a `nono`
 * stub on `PATH` that answers `--version` but fails every `nono run` (both the
 * Landlock grant dry-run and the real wrap) and drives the built CLI with
 * `AGENT_HARNESS=opencode`, whose CLI is a recording stub.
 *
 * The docs do not say what `auto` should do here. The area file records the
 * observed behavior (the run fails closed; no fallback). This test asserts
 * only what must hold whichever way that is decided: the agent never runs
 * outside a sandbox without the documented unsandboxed warning, `devintern
 * sandbox` surfaces nono's start failure, and the doctor's exit status agrees
 * with whether the run worked. No real sandbox binary, agent CLI, account, or
 * network access is involved.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { command, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import {
  pathWithoutProvider,
  runtimeBinDir,
  SandboxWorkspace,
  stubExecutable,
} from "../../helpers/sandbox";

const NONO_START_ERROR = "nono: Sandbox initialization failed: e2e stub cannot start";

/** A `nono` that is found and reports a version, but whose `run` always fails. */
function brokenNonoStub(log: string): string {
  return [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> "${log}"`,
    'case "${1:-}" in',
    '  --version) echo "nono 0.0.0-e2e-stub"; exit 0 ;;',
    "esac",
    `echo "${NONO_START_ERROR}" >&2`,
    "exit 1",
    "",
  ].join("\n");
}

/**
 * opencode stub: logs `<argv> nono=<yes|no>` per spawn, answers `--version`,
 * and otherwise prints a summary block without touching the repository.
 */
function recordingOpencodeStub(log: string): string {
  return [
    "#!/bin/sh",
    "nono=no",
    'if [ -n "${NONO_CAP_FILE:-}" ] && [ -f "$NONO_CAP_FILE" ]; then nono=yes; fi',
    `printf '%s nono=%s\\n' "\${1:-}" "$nono" >> "${log}"`,
    'if [ "${1:-}" = "--version" ]; then echo "1.0.0"; exit 0; fi',
    "exit 0",
    "",
  ].join("\n");
}

/** A signed-out `sbx`: docker detects as unusable and must never be wrapped. */
function signedOutSbxStub(log: string): string {
  return [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> "${log}"`,
    'case "${1:-}" in',
    '  ls) echo "Not authenticated to Docker" >&2; exit 1 ;;',
    "esac",
    'echo "stub"',
    "",
  ].join("\n");
}

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

test.skipIf(!existsSync(cliPath))(
  "auto with an installed nono that cannot start never runs the agent under a sandbox it did not apply",
  async () => {
    const run = await new SandboxWorkspace({ provider: "auto" }).prepare();
    try {
      const bin = join(run.root, "stub-bin");
      mkdirSync(bin, { recursive: true });
      const nonoLog = join(run.root, "nono-calls.txt");
      const opencodeLog = join(run.root, "opencode-calls.txt");
      const sbxLog = join(run.root, "sbx-calls.txt");
      stubExecutable(bin, "nono", brokenNonoStub(nonoLog));
      stubExecutable(bin, "sbx", signedOutSbxStub(sbxLog));
      // native is available (bwrap stub) but cannot wrap opencode, so nono is
      // the provider auto prefers for this harness.
      stubExecutable(bin, "bwrap", "#!/bin/sh\nexit 0\n");
      const opencode = stubExecutable(bin, "opencode", recordingOpencodeStub(opencodeLog));
      const path = [
        bin,
        pathWithoutProvider("nono", [runtimeBinDir(), process.env.PATH ?? ""].join(delimiter)),
      ].join(delimiter);
      expect(Bun.which("nono", { PATH: path })).toBe(join(bin, "nono"));
      const overrides = { PATH: path, AGENT_HARNESS: "opencode", OPENCODE_CLI_PATH: opencode };
      const headBefore = await run.git("rev-parse", "HEAD");

      // Doctor: auto still names nono (detection only needs it on PATH), and
      // the sandboxed harness preflight surfaces nono's start failure.
      const doctor = await command([process.execPath, cliPath, "sandbox"], run.root, {
        ...run.env,
        ...overrides,
      });
      const report = `${doctor.stdout}\n${doctor.stderr}`;
      expect(report).toContain("Configured: AGENT_SANDBOX=auto");
      expect(report).toContain("AGENT_SANDBOX=auto would pick: nono (for opencode)");
      expect(report).toMatch(/opencode\s+\S+ FAIL — nono: Sandbox initialization failed/);
      expect(report).not.toContain("would pick: docker");
      expect(report).not.toContain("would pick: native (for opencode)");
      // The doctor actually tried to start nono (not just `--version`).
      expect(lines(nonoLog).some((call) => call.startsWith("run "))).toBe(true);

      const callsBeforeRun = lines(opencodeLog).length;
      const result = await run.run(overrides, [], { createPr: false, probeAgent: false });
      const text = `${result.stdout}\n${result.stderr}`;
      const agentSpawns = lines(opencodeLog)
        .slice(callsBeforeRun)
        .filter((call) => !call.startsWith("--version "));
      const diagnostics = [
        `exit ${result.exitCode}`,
        `opencode agent spawns: ${JSON.stringify(agentSpawns)}`,
        `nono calls: ${JSON.stringify(lines(nonoLog))}`,
        text,
      ].join("\n");

      // Invariant: an agent spawn without nono's marker is only acceptable when
      // the run said so with the documented unsandboxed warning. (The stub
      // nono never execs its command, so a marked spawn is impossible here.)
      const unsandboxed = agentSpawns.filter((call) => call.endsWith("nono=no"));
      if (unsandboxed.length > 0) {
        expect(text, diagnostics).toContain("running the agent unsandboxed");
      }
      // The doctor's verdict matches the run: it exits non-zero exactly when
      // the configuration cannot run.
      expect(doctor.exitCode !== 0, diagnostics).toBe(result.exitCode !== 0);
      // docker is explicit-only: only its detection probe ever ran.
      expect(
        lines(sbxLog).filter((call) => !/^(ls|version)\b/.test(call)),
        diagnostics,
      ).toEqual([]);

      if (result.exitCode !== 0) {
        // Observed today: the run fails closed on nono's start error, the agent
        // never runs, and nothing is committed or pushed.
        expect(agentSpawns, diagnostics).toEqual([]);
        expect(text, diagnostics).toContain(NONO_START_ERROR);
        expect(text, diagnostics).not.toContain("running the agent unsandboxed");
        expect(await run.git("rev-parse", "HEAD")).toBe(headBefore);
        expect(await run.git("status", "--porcelain")).toBe("");
        expect(await run.remoteSha(run.head)).toBeUndefined();
      }
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);
