/**
 * `devintern worker proposals [list|show <id>|apply <id>|discard <id>]`:
 * review and act on changes the configuration assistant proposed.
 */

import { parseArgs } from "util";

import { writeStderr, writeStdout } from "../cli/stdio";
import { isStaleApplying, ProposalStore } from "../state/proposals";
import type { Proposal } from "../state/proposals";
import { resolveSelectedWorkspace } from "../worker/dashboard-read-cli";
import { workspaceDbPath } from "../workspace/paths";
import { applyProposal, discardProposal } from "./apply";
import type { ApplyDeps, ApplyOutcome } from "./apply";
import { describeProposal, toProposalView } from "./view";

export interface ProposalsCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const PROCESS_IO: ProposalsCliIo = { stdout: writeStdout, stderr: writeStderr };

/** Injectable apply collaborators (tests). */
export type ProposalsCliDeps = Partial<Omit<ApplyDeps, "workspaceDir" | "store">>;

export function proposalsUsage(): string {
  return [
    "Usage: devintern worker proposals [list|show <id>|apply <id>|discard <id>] [--json] [--workspace <path>]",
    "",
    "Changes proposed by an assistant through `devintern mcp`. Nothing is applied",
    "until you run `apply`; each proposal can be applied once.",
    "",
    "Subcommands:",
    "  list           Pending and in-progress proposals, newest first (default;",
    "                 --all includes applied/discarded)",
    "  show <id>      One proposal with its diff or task details",
    "  apply <id>     Apply it: write workspace.toml or an automation's prompt file,",
    "                 enqueue the task, or run the automation",
    "  discard <id>   Drop a pending proposal (kept as history)",
    "",
    "Options:",
    "  --all               With list: include applied and discarded proposals",
    "  --json              Print JSON",
    "  --workspace <path>  Use this workspace.toml or workspace directory (default:",
    "                      ~/.devintern, or DEVINTERN_WORKSPACE_DIR)",
    "  -h, --help          Display this help message",
    "",
  ].join("\n");
}

function renderList(proposals: Proposal[]): string {
  if (proposals.length === 0) return "No proposals.";
  return proposals
    .map(
      (proposal) =>
        `${proposal.id}  ${proposal.status.padEnd(9)}  ${new Date(proposal.createdAt).toISOString()}  ${describeProposal(proposal)}${
          isStaleApplying(proposal) ? "  (apply was interrupted; apply or discard it again)" : ""
        }`,
    )
    .join("\n");
}

function renderShow(proposal: Proposal): string {
  const view = toProposalView(proposal);
  const lines = [
    `Proposal ${view.id} (${view.status})`,
    `  ${describeProposal(proposal)}`,
    `  Created: ${view.createdAt}`,
  ];
  if (view.rationale) lines.push(`  Why: ${view.rationale}`);
  if (view.lastError) lines.push(`  Last apply failed: ${view.lastError}`);
  if (view.result) lines.push(`  Result: ${view.result.summary}`);
  if (proposal.kind === "workspace_config" || proposal.kind === "automation_prompt") {
    lines.push("", proposal.payload.diff.trimEnd());
  }
  if (proposal.kind === "task" || proposal.kind === "pr_feedback") {
    lines.push("", proposal.payload.body);
  }
  return lines.join("\n");
}

function reportOutcome(outcome: ApplyOutcome, json: boolean, io: ProposalsCliIo): number {
  if (!outcome.ok) {
    if (json)
      io.stdout(`${JSON.stringify({ ok: false, code: outcome.code, error: outcome.error })}\n`);
    else io.stderr(`❌ ${outcome.error}\n`);
    return 1;
  }
  if (json)
    io.stdout(`${JSON.stringify({ ok: true, proposal: toProposalView(outcome.proposal) })}\n`);
  else {
    const summary =
      outcome.proposal.result?.summary ??
      `Proposal ${outcome.proposal.id} ${outcome.proposal.status}.`;
    io.stdout(`✅ ${summary}\n`);
  }
  return 0;
}

interface ParsedProposalArgs {
  action: string;
  id?: string;
  json: boolean;
  all: boolean;
  workspace?: string;
}

function parseProposalArgs(
  args: string[],
): ParsedProposalArgs | { help: true } | { error: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        json: { type: "boolean" },
        all: { type: "boolean" },
        workspace: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (parsed.values.help) return { help: true };
  const [action = "list", id, ...extra] = parsed.positionals;
  if (!["list", "show", "apply", "discard"].includes(action)) {
    return { error: `Unknown proposals subcommand: ${action}` };
  }
  if (action !== "list" && !id)
    return { error: `Usage: devintern worker proposals ${action} <id>` };
  if (extra.length > 0 || (action === "list" && id)) return { error: "Too many arguments." };
  return {
    action,
    id,
    json: parsed.values.json === true,
    all: parsed.values.all === true,
    workspace: parsed.values.workspace,
  };
}

async function runAction(
  parsed: ParsedProposalArgs,
  ctx: { workspaceDir: string; store: ProposalStore; deps: ProposalsCliDeps; io: ProposalsCliIo },
): Promise<number> {
  const { store, io } = ctx;
  const id = parsed.id ?? "";
  switch (parsed.action) {
    case "show": {
      const proposal = store.get(id);
      if (!proposal) {
        io.stderr(`❌ No proposal ${id}.\n`);
        return 1;
      }
      io.stdout(
        parsed.json ? `${JSON.stringify(toProposalView(proposal))}\n` : `${renderShow(proposal)}\n`,
      );
      return 0;
    }
    case "apply":
      return reportOutcome(
        await applyProposal({ ...ctx.deps, workspaceDir: ctx.workspaceDir, store }, id),
        parsed.json,
        io,
      );
    case "discard":
      return reportOutcome(discardProposal(store, id), parsed.json, io);
    default: {
      // In-flight and interrupted applies stay visible so they can be recovered.
      const proposals = store.list(parsed.all ? {} : { status: ["pending", "applying"] });
      io.stdout(
        parsed.json
          ? `${JSON.stringify({ proposals: proposals.map(toProposalView) })}\n`
          : `${renderList(proposals)}\n`,
      );
      return 0;
    }
  }
}

/**
 * Run `devintern worker proposals ...`.
 *
 * @returns Process exit code (0 success, 1 error)
 */
export async function runWorkerProposals(
  args: string[],
  io: ProposalsCliIo = PROCESS_IO,
  deps: ProposalsCliDeps = {},
): Promise<number> {
  const parsed = parseProposalArgs(args);
  if ("help" in parsed) {
    io.stdout(proposalsUsage());
    return 0;
  }
  if ("error" in parsed) {
    io.stderr(`❌ ${parsed.error}\n   Run \`devintern worker proposals --help\` for usage.\n`);
    return 1;
  }
  const workspace = resolveSelectedWorkspace(parsed.workspace);
  if (!workspace.ok) {
    io.stderr(`❌ ${workspace.error}\n`);
    return 1;
  }
  const dbPath = workspaceDbPath(workspace.dir);
  // list and show only read: open without schema setup so they work where
  // queue.db or its directory is not writable (assistant sandbox, read-only mounts).
  const readonly = parsed.action === "list" || parsed.action === "show";
  const store = new ProposalStore(dbPath, { readonly });
  try {
    return await runAction(parsed, { workspaceDir: workspace.dir, store, deps, io });
  } catch (error) {
    return reportStoreError(parsed, dbPath, error, io);
  } finally {
    store.close();
  }
}

/** One-line error for a proposals database that cannot be read or written. */
function reportStoreError(
  parsed: ParsedProposalArgs,
  dbPath: string,
  error: unknown,
  io: ProposalsCliIo,
): number {
  const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0];
  const message = `Could not ${parsed.action === "list" || parsed.action === "show" ? "read" : "update"} proposals in ${dbPath}: ${reason}`;
  if (parsed.json && (parsed.action === "apply" || parsed.action === "discard"))
    io.stdout(`${JSON.stringify({ ok: false, code: "store_error", error: message })}\n`);
  else io.stderr(`❌ ${message}\n`);
  return 1;
}
