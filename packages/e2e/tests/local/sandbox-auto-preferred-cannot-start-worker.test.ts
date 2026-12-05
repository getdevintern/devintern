/**
 * A real `devintern worker` with `AGENT_SANDBOX=auto` when the provider `auto`
 * prefers (nono, for opencode) is installed but cannot start.
 *
 * The one-shot twin is `sandbox-auto-preferred-cannot-start.test.ts`. Here a
 * `nono` stub on `PATH` answers `--version` but fails every `nono run`, the
 * harness is a recording opencode stub, and one task is queued. The test
 * asserts what must hold whichever way the product decides: the agent never
 * runs outside a sandbox without the documented unsandboxed warning, nothing
 * is pushed when the agent never ran, and the run settles as a visible failure
 * rather than a silent success. No real sandbox binary, agent, or network.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathWithoutProvider, runtimeBinDir, stubExecutable } from "../../helpers/sandbox";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const NONO_START_ERROR = "nono: Sandbox initialization failed: e2e stub cannot start";

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

test.skipIf(!existsSync(cliPath))(
  "a worker with auto and an installed nono that cannot start never runs the agent unsandboxed silently",
  async () => {
    const worker = new WorkerFixture({ env: { AGENT_SANDBOX: "auto" } });
    try {
      await worker.prepare();
      const bin = join(worker.root, "stub-bin");
      mkdirSync(bin, { recursive: true });
      const nonoLog = join(worker.root, "nono-calls.txt");
      const opencodeLog = join(worker.root, "opencode-calls.txt");
      stubExecutable(
        bin,
        "nono",
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> "${nonoLog}"`,
          'if [ "${1:-}" = "--version" ]; then echo "nono 0.0.0-e2e-stub"; exit 0; fi',
          `echo "${NONO_START_ERROR}" >&2`,
          "exit 1",
          "",
        ].join("\n"),
      );
      // native is available but cannot wrap opencode, so nono is preferred.
      stubExecutable(bin, "bwrap", "#!/bin/sh\nexit 0\n");
      const opencode = stubExecutable(
        bin,
        "opencode",
        [
          "#!/bin/sh",
          "nono=no",
          'if [ -n "${NONO_CAP_FILE:-}" ] && [ -f "$NONO_CAP_FILE" ]; then nono=yes; fi',
          `printf '%s nono=%s\\n' "\${1:-}" "$nono" >> "${opencodeLog}"`,
          'if [ "${1:-}" = "--version" ]; then echo "1.0.0"; exit 0; fi',
          "exit 0",
          "",
        ].join("\n"),
      );
      worker.env.PATH = [
        bin,
        pathWithoutProvider("nono", [runtimeBinDir(), worker.env.PATH ?? ""].join(delimiter)),
      ].join(delimiter);
      delete worker.env.AGENT_CLI_PATH;
      worker.env.AGENT_HARNESS = "opencode";
      worker.env.OPENCODE_CLI_PATH = opencode;

      const task = await worker.addTask({
        title: "Auto sandbox with a nono that cannot start",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();
      // Observed: a harness that cannot start is deferred, not failed. The row
      // goes back to pending with a deferred run, and later polls retry it.
      const settled = await worker.waitFor(
        `injected task #${task.id} to be deferred after the start failure`,
        () => {
          const current = worker.injectedTask(task.id);
          return current?.status === "pending" &&
            worker.runRecords(task.task_key).some((run) => run.status === "deferred")
            ? current
            : undefined;
        },
        60_000,
      );
      const runs = worker.runRecords(task.task_key);
      const agentSpawns = lines(opencodeLog).filter((call) => !call.startsWith("--version "));
      const diagnostics = [
        `injected task #${task.id} settled as "${settled.status}": ${settled.message ?? ""}`,
        `runs: ${JSON.stringify(runs)}`,
        `opencode agent spawns: ${JSON.stringify(agentSpawns)}`,
        `nono calls: ${JSON.stringify(lines(nonoLog))}`,
        worker.tail(),
      ].join("\n");

      // Never a silent unsandboxed run.
      const unsandboxed = agentSpawns.filter((call) => call.endsWith("nono=no"));
      if (unsandboxed.length > 0) {
        expect(worker.logs, diagnostics).toContain("running the agent unsandboxed");
      }
      // nono was really asked to start (not just probed with --version).
      expect(
        lines(nonoLog).some((call) => call.startsWith("run ")),
        diagnostics,
      ).toBe(true);

      // Observed today: fail closed. The agent never runs, the run is a visible
      // deferral naming nono's start error, and nothing is pushed.
      expect(agentSpawns, diagnostics).toEqual([]);
      expect(settled.status, diagnostics).toBe("pending");
      expect(
        runs.every((run) => run.status === "deferred"),
        diagnostics,
      ).toBe(true);
      expect(runs[0]?.outcome_reason ?? "", diagnostics).toContain(NONO_START_ERROR);
      expect(
        runs.some((run) => run.status === "succeeded"),
        diagnostics,
      ).toBe(false);
      expect(worker.logs, diagnostics).toContain(NONO_START_ERROR);
      expect(worker.logs, diagnostics).not.toContain("running the agent unsandboxed");
      expect(await worker.remoteBranches(), diagnostics).toEqual([worker.baseBranch]);
      // The daemon stays up after the failed run.
      expect(worker.running, diagnostics).toBe(true);
    } finally {
      await worker.dispose();
    }
  },
  120_000,
);
