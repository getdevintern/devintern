/**
 * `devintern worker advise dismiss|reopen <key>`: record a person's decision
 * about an advisor finding. `advise` itself is a read command
 * (`dashboard-read-advisor.ts`).
 */

import { parseArgs } from "util";

import { setFindingStatus } from "../advisor/evaluate";
import type { FindingStatusChange } from "../advisor/evaluate";
import { reportCommandFailure } from "../cli/command-failure";
import type { CommandFailure } from "../cli/command-failure";
import { writeStderr, writeStdout } from "../cli/stdio";
import { resolveWorkspaceDir, workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import { probeDatabase } from "./database-probe";
import { resolveSelectedWorkspace } from "./dashboard-read-cli";
import type { WorkerReadIo } from "./dashboard-read-cli";

const ADVISE_ACTIONS = ["dismiss", "reopen"] as const;
export type AdviseAction = (typeof ADVISE_ACTIONS)[number];

export function isAdviseAction(value: string | undefined): value is AdviseAction {
  return (ADVISE_ACTIONS as readonly string[]).includes(value ?? "");
}

const HELP: Record<AdviseAction, string> = {
  dismiss: [
    "Usage: devintern worker advise dismiss <key> [--reason <text>] [--json] [--workspace <path>]",
    "",
    "Hide an advisor finding. It opens again when it gets 1.5 times worse (a share: or reaches",
    "100%), or when the problem goes away and comes back.",
    "`devintern worker advise` lists the keys.",
    "",
  ].join("\n"),
  reopen: [
    "Usage: devintern worker advise reopen <key> [--json] [--workspace <path>]",
    "",
    "Show a dismissed advisor finding again. `devintern worker advise --all` lists the keys.",
    "",
  ].join("\n"),
};

function parseAdviseArgs(action: AdviseAction, args: string[]) {
  return parseArgs({
    args,
    options: {
      json: { type: "boolean" },
      workspace: { type: "string" },
      help: { type: "boolean", short: "h" },
      ...(action === "dismiss" ? { reason: { type: "string" as const } } : {}),
    },
    allowPositionals: true,
    strict: true,
  });
}

function refusal(key: string, reason: "not_found" | "resolved"): CommandFailure {
  return {
    code: "not_found",
    message:
      reason === "resolved"
        ? `finding "${key}" is already resolved; there is nothing to change`
        : `no advisor finding "${key}"`,
    hints: ["   `devintern worker advise --all` lists every finding with its key."],
    subject: { missing: "finding" },
  };
}

/** Run one action and return the exit code. */
export function runWorkerAdviseAction(
  action: AdviseAction,
  args: string[],
  io: WorkerReadIo = { stdout: writeStdout, stderr: writeStderr },
): number {
  const sinks = {
    json: args.includes("--json"),
    log: (message: string) => io.stdout(`${message}\n`),
    error: (message: string) => io.stderr(`${message}\n`),
  };
  let workspaceDir = resolveWorkspaceDir();
  const fail = (failure: CommandFailure): number =>
    reportCommandFailure(failure, sinks, {
      workspaceDir,
      configPath: workspaceConfigPath(workspaceDir),
    });
  const usage = (message: string): number =>
    fail({
      code: "invalid_arguments",
      message,
      hints: [`   Run \`devintern worker advise ${action} --help\` for usage.`],
      subject: { command: "worker advise" },
    });

  let parsed: ReturnType<typeof parseAdviseArgs>;
  try {
    parsed = parseAdviseArgs(action, args);
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(HELP[action]);
    return 0;
  }
  const [key] = positionals;
  if (!key || positionals.length > 1) return usage(`advise ${action} takes one finding key`);

  const workspace = resolveSelectedWorkspace(values.workspace);
  if (!workspace.ok) return fail({ code: "no_workspace", message: workspace.error });
  workspaceDir = workspace.dir;
  const dbPath = workspaceDbPath(workspaceDir);
  const probe = probeDatabase(dbPath);
  if (probe.kind !== "ok") return fail({ code: "database_unavailable", message: probe.message });

  let change: FindingStatusChange;
  try {
    const reason = "reason" in values ? String(values.reason).trim() : "";
    change = setFindingStatus(
      { dbPath, workspaceDir },
      key,
      action === "dismiss"
        ? { status: "dismissed", ...(reason ? { reason } : {}) }
        : { status: "open" },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail({ code: "write_failed", message: `could not ${action} the finding: ${message}` });
  }
  if (!change.ok) return fail(refusal(key, change.reason));
  const { finding } = change;
  sinks.log(
    sinks.json
      ? JSON.stringify({ finding })
      : finding.status === "resolved"
        ? `✅ ${key} is no longer reported, so it is now resolved.`
        : `✅ ${key} is now ${finding.status}.`,
  );
  return 0;
}
