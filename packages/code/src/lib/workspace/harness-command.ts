/**
 * `devintern worker harness clear-limit <harness> [--until <iso>] [--json]`.
 *
 * Clears a falsely recorded usage-limit window and lets the running worker
 * reselect the highest-priority available harness, without a restart.
 */

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import { rawWorkspaceFlag, reportCommandFailure, stepContextFor } from "../cli/command-failure";
import { clearHarnessLimitAction, clearLimitFailureDetails } from "../worker/harness-limit";
import { workspaceDbPath } from "./paths";

export interface WorkerHarnessCommandOptions {
  log?: (message: string) => void;
  error?: (message: string) => void;
  /** Override the wait for the running worker's answer (tests). */
  waitMs?: number;
}

export function workerHarnessUsage(): string {
  return [
    "Usage: devintern worker harness clear-limit <harness> [options]",
    "",
    "Clear a recorded usage-limit window for one agent harness. The running",
    "worker drops its in-memory window through a control request and switches",
    "back to the highest-priority harness, exactly as if the limit had expired.",
    "With no worker running, only the persisted window is cleared; the next",
    "start applies the same priority order.",
    "",
    "A real usage limit will simply be hit again: this changes DevIntern's",
    "bookkeeping, not the account's quota.",
    "",
    "Options:",
    "  --until <iso>       Set a window ending at this ISO-8601 time instead",
    "  --json              Print {harness, cleared, untilMs, workerRunning, ...}",
    "  --workspace <path>  Use this workspace.toml (default: ~/.devintern/)",
    "  -h, --help          Show this help",
    "",
    "Exit status: 0 when the window was updated, 1 otherwise.",
  ].join("\n");
}

type ParsedHarnessArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "clear"; harness: string; untilMs?: number; json: boolean; workspacePath?: string };

/** Parse `worker harness` arguments (kept pure for tests). */
export function parseWorkerHarnessArgs(args: string[]): ParsedHarnessArgs {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    return { kind: "help" };
  }
  if (subcommand !== "clear-limit") {
    return { kind: "error", message: `unknown harness command: ${subcommand}` };
  }
  let parsed: ReturnType<typeof parseClearArgs>;
  try {
    parsed = parseClearArgs(rest);
  } catch (error) {
    return { kind: "error", message: (error as Error).message };
  }
  if (parsed.values.help) return { kind: "help" };
  if (parsed.positionals.length !== 1 || !parsed.positionals[0]?.trim()) {
    return { kind: "error", message: "worker harness clear-limit takes exactly one harness name." };
  }
  let untilMs: number | undefined;
  if (parsed.values.until !== undefined) {
    untilMs = Date.parse(parsed.values.until);
    if (!Number.isFinite(untilMs)) {
      return { kind: "error", message: "--until requires an ISO-8601 timestamp." };
    }
  }
  return {
    kind: "clear",
    harness: parsed.positionals[0].trim(),
    ...(untilMs !== undefined ? { untilMs } : {}),
    json: parsed.values.json ?? false,
    ...(parsed.values.workspace ? { workspacePath: parsed.values.workspace } : {}),
  };
}

function parseClearArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      until: { type: "string" },
      json: { type: "boolean" },
      workspace: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

/** Run `worker harness <subcommand>`. Returns the process exit code. */
export async function runWorkerHarnessCommand(
  args: string[],
  options: WorkerHarnessCommandOptions = {},
): Promise<number> {
  const log = options.log ?? ((message: string) => console.log(message));
  const error = options.error ?? ((message: string) => console.error(message));
  const parsed = parseWorkerHarnessArgs(args);
  if (parsed.kind === "help") {
    log(workerHarnessUsage());
    return 0;
  }
  if (parsed.kind === "error") {
    return reportCommandFailure(
      {
        code: "invalid_arguments",
        message: parsed.message,
        hints: ["   Run `devintern worker harness clear-limit --help` for usage."],
        subject: { command: "worker harness clear-limit" },
      },
      { json: args.includes("--json"), log, error },
      stepContextFor(rawWorkspaceFlag(args)),
    );
  }
  const steps = stepContextFor(parsed.workspacePath);
  const selectedDir = steps.workspaceDir;
  if (!existsSync(steps.configPath)) {
    return reportCommandFailure(
      { code: "no_workspace", message: `No workspace.toml at ${steps.configPath}.` },
      { json: parsed.json, log, error },
      steps,
    );
  }
  const outcome = await clearHarnessLimitAction({
    workspaceDir: selectedDir,
    dbPath: workspaceDbPath(selectedDir),
    harness: parsed.harness,
    actor: "cli",
    ...(parsed.untilMs !== undefined ? { untilMs: parsed.untilMs } : {}),
    ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}),
  });
  if (!outcome.ok) {
    if (parsed.json) {
      log(
        JSON.stringify({
          harness: parsed.harness,
          cleared: false,
          error: outcome.error,
          ...clearLimitFailureDetails(outcome, parsed.harness, steps),
        }),
      );
    }
    error(`❌ ${outcome.error}`);
    return 1;
  }
  if (parsed.json) {
    log(JSON.stringify(outcome.result));
  } else {
    log(`✅ ${outcome.result.message}`);
    if (outcome.result.activeHarness) {
      log(`   Active harness: ${outcome.result.activeHarness}`);
    }
  }
  return 0;
}
