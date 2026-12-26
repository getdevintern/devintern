/**
 * `devintern worker advise dismiss|fixed|reopen <key>`: record a person's decision
 * about an advisor finding, or (dismiss and reopen) an opportunity or a result. `advise` itself is a read command
 * (`dashboard-read-advisor.ts`).
 */

import { parseArgs } from "util";

import { advisorNoun, setAdvisorStatus } from "../advisor/change-status";
import type { AdvisorStatusChange } from "../advisor/change-status";
import type { FindingAction } from "../advisor/evaluate";
import type { AdvisorFinding, AdvisorOpportunity, AutomationResult } from "../advisor/types";
import { reportCommandFailure } from "../cli/command-failure";
import type { CommandFailure } from "../cli/command-failure";
import { writeStderr, writeStdout } from "../cli/stdio";
import { resolveWorkspaceDir, workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import { probeDatabase } from "./database-probe";
import { resolveSelectedWorkspace } from "./dashboard-read-cli";
import type { WorkerReadIo } from "./dashboard-read-cli";

const ADVISE_ACTIONS = ["dismiss", "fixed", "reopen"] as const;
export type AdviseAction = (typeof ADVISE_ACTIONS)[number];

export function isAdviseAction(value: string | undefined): value is AdviseAction {
  return (ADVISE_ACTIONS as readonly string[]).includes(value ?? "");
}

const HELP: Record<AdviseAction, string> = {
  dismiss: [
    "Usage: devintern worker advise dismiss <key> [--reason <text>] [--json] [--workspace <path>]",
    "",
    "Hide an advisor finding. It opens again when it gets 1.5 times worse (a share: or reaches",
    "100%), or when the problem goes away and comes back. A dismissed opportunity or result of an",
    "added automation never returns.",
    "`devintern worker advise` lists the keys.",
    "",
  ].join("\n"),
  fixed: [
    "Usage: devintern worker advise fixed <key> [--json] [--workspace <path>]",
    "",
    "Mark an advisor finding as fixed. From now on it is judged only by runs that start later: it",
    "opens again if they show the problem, and resolves if there are enough of them without it.",
    "`devintern worker advise` lists the keys; `advise reopen <key>` takes the mark back.",
    "",
  ].join("\n"),
  reopen: [
    "Usage: devintern worker advise reopen <key> [--json] [--workspace <path>]",
    "",
    "Show a dismissed advisor finding, opportunity or result again, or take back that a finding was",
    "marked as fixed: all its runs count again. `devintern worker advise --all` lists the keys.",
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

function findingAction(action: AdviseAction, reason: string): FindingAction {
  if (action === "dismiss") return { status: "dismissed", ...(reason ? { reason } : {}) };
  return { status: action === "fixed" ? "fixed" : "open" };
}

const FAILED_TO: Record<AdviseAction, string> = {
  dismiss: "dismiss the finding",
  fixed: "mark the finding as fixed",
  reopen: "reopen the finding",
};

function successText({
  key,
  status,
}: AdvisorFinding | AdvisorOpportunity | AutomationResult): string {
  if (status === "resolved") return `✅ ${key} is no longer reported, so it is now resolved.`;
  if (status === "fixed") {
    return `✅ ${key} is now marked as fixed. Only runs that start from now on count for it.`;
  }
  return `✅ ${key} is now ${status}.`;
}

function refusal(key: string, reason: "not_found" | "resolved" | "not_a_problem"): CommandFailure {
  const noun = advisorNoun(key);
  if (reason === "not_a_problem") {
    return {
      code: "invalid_arguments",
      message: `"${key}" is ${noun === "result" ? "a" : "an"} ${noun}, not a problem to mark as fixed`,
      hints: [`   Hide it with \`devintern worker advise dismiss ${key}\`.`],
      subject: { command: "worker advise" },
    };
  }
  return {
    code: "not_found",
    message:
      reason === "resolved"
        ? `${noun} "${key}" is already resolved; there is nothing to change`
        : `no advisor ${noun} "${key}"`,
    hints: ["   `devintern worker advise --all` lists everything with its key."],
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
  if (!key || positionals.length > 1) return usage(`advise ${action} takes one key`);

  const workspace = resolveSelectedWorkspace(values.workspace);
  if (!workspace.ok) return fail({ code: "no_workspace", message: workspace.error });
  workspaceDir = workspace.dir;
  const dbPath = workspaceDbPath(workspaceDir);
  const probe = probeDatabase(dbPath);
  if (probe.kind !== "ok") return fail({ code: "database_unavailable", message: probe.message });

  let change: AdvisorStatusChange;
  try {
    const reason = "reason" in values ? String(values.reason).trim() : "";
    change = setAdvisorStatus({ dbPath, workspaceDir }, key, findingAction(action, reason));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail({ code: "write_failed", message: `could not ${FAILED_TO[action]}: ${message}` });
  }
  if (!change.ok) return fail(refusal(key, change.reason));
  const { ok: _ok, ...changed } = change;
  const item =
    "finding" in changed
      ? changed.finding
      : "result" in changed
        ? changed.result
        : changed.opportunity;
  const text = successText(item);
  sinks.log(sinks.json ? JSON.stringify(changed) : text);
  return 0;
}
