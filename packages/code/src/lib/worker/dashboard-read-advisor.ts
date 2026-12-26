/** `devintern worker advise`: the read command's spec and its text output. */

import { ADVISOR_CHECKS } from "../advisor/checks/index";
import { shellQuote, workspaceFlagFor } from "../account/worker-pilot";
import type {
  AdvisorEvidence,
  AdvisorFinding,
  AdvisorOpportunity,
  AdvisorReport,
  AutomationResult,
  SkippedCheck,
} from "../advisor/types";
import { handleAdvisor } from "../observability/dashboard-advisor";
import { workspaceConfigPath } from "../workspace/paths";
import type { CommandSpec } from "./dashboard-read-cli";

const DOCS_ORIGIN = "https://devintern.com";

function iconOf({ status, severity }: AdvisorFinding): string {
  if (status === "dismissed") return "🔕";
  if (status === "resolved" || status === "fixed") return "✅";
  return severity === "warning" ? "⚠️ " : "ℹ️ ";
}

function evidenceLines(evidence: readonly AdvisorEvidence[]): string[] {
  const runs = evidence.flatMap((item) => ("runId" in item ? [`#${item.runId}`] : []));
  return runs.length > 0 ? [`   Runs: ${runs.join(", ")}`] : [];
}

/** `Marked as fixed: 2026-12-26, 2 later runs so far`. */
function fixedLines({ status, fixedAt, laterRuns = 0 }: AdvisorFinding): string[] {
  if (status !== "fixed" || fixedAt === undefined) return [];
  const date = new Date(fixedAt).toISOString().slice(0, 10);
  return [
    `   Marked as fixed: ${date}, ${laterRuns} later run${laterRuns === 1 ? "" : "s"} so far`,
  ];
}

function findingLines(finding: AdvisorFinding): string[] {
  const open = finding.status === "open";
  const nextStep = ADVISOR_CHECKS.find((check) => check.id === finding.check)?.nextStep(finding);
  return [
    "",
    `${iconOf(finding)} ${finding.title}${open ? "" : ` (${finding.status})`}`,
    `   ${finding.detail}`,
    ...evidenceLines(finding.evidence),
    ...(finding.dismissedReason ? [`   Dismissed: ${finding.dismissedReason}`] : []),
    ...fixedLines(finding),
    ...(open && nextStep ? [`   Next: ${nextStep}`] : []),
    ...(finding.docsPath ? [`   Docs: ${DOCS_ORIGIN}${finding.docsPath}`] : []),
    `   Key:  ${finding.key}`,
  ];
}

/** `automation-failing (2 of 3 runs needed)`, or `automation-failing:retro (...)` for one subject. */
const skippedText = ({ check, key, reason }: SkippedCheck) => `${key ?? check} (${reason})`;

/** The command that installs a suggested pack, or null for an action without one. */
function addPackCommand(
  { action, repo }: AdvisorOpportunity,
  workspaceFlag: string,
): string | null {
  if (action.kind !== "add_pack") return null;
  const id = action.automationId ? ` --id ${shellQuote(action.automationId)}` : "";
  return `devintern automations add ${shellQuote(action.packId)} --repo ${shellQuote(repo)}${id}${workspaceFlag}`;
}

/** The lines a person can add to `workspace.toml`; nothing here applies them. */
function configLines({ action }: AdvisorOpportunity): string[] {
  if (action.kind !== "config_change") return [];
  return [
    `   Affects: ${action.repos.join(", ")}`,
    `   Set in workspace.toml, under ${action.section}:`,
    ...action.lines.map((line) => `     ${line}`),
  ];
}

function opportunityLines(opportunity: AdvisorOpportunity, workspaceFlag: string): string[] {
  const { status, title, detail, requires = [], dismissedReason, docsPath, key } = opportunity;
  const open = status === "open";
  const command = open ? addPackCommand(opportunity, workspaceFlag) : null;
  return [
    "",
    `${open ? "💡" : status === "dismissed" ? "🔕" : "✅"} ${title}${open ? "" : ` (${status})`}`,
    `   ${detail}`,
    ...(dismissedReason ? [`   Dismissed: ${dismissedReason}`] : []),
    ...(open && requires.length > 0 ? [`   Needs: ${requires.join(", ")}`] : []),
    ...(open ? configLines(opportunity) : []),
    ...(command ? [`   Add:  ${command}`] : []),
    ...(docsPath ? [`   Docs: ${DOCS_ORIGIN}${docsPath}`] : []),
    `   Key:  ${key}`,
  ];
}

/** The block after the findings; empty when there is nothing to list. */
function opportunityBlock(report: AdvisorReport, workspaceFlag: string): string[] {
  const { opportunities = [], moreOpportunities = 0 } = report;
  if (opportunities.length === 0) return [];
  const anyOpen = opportunities.some((opportunity) => opportunity.status === "open");
  return [
    "",
    "Opportunities: what this workspace could gain from.",
    ...opportunities.flatMap((opportunity) => opportunityLines(opportunity, workspaceFlag)),
    ...(moreOpportunities > 0
      ? ["", `${moreOpportunities} more: add or dismiss one of these to see the next.`]
      : []),
    ...(anyOpen ? ["", "Hide one for good with: devintern worker advise dismiss <key>"] : []),
  ];
}

/** `📊 Docs drift on web-app: 3 PRs merged, 1 open, since 2 December`. */
function resultLines(result: AutomationResult): string[] {
  const { status, title, detail, addedAt, dismissedReason, key } = result;
  const since = new Date(addedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  const open = status === "open";
  return [
    `${open ? "📊" : "🔕"} ${title}: ${detail}, since ${since}${open ? "" : ` (${status})`}`,
    ...(dismissedReason ? [`   Dismissed: ${dismissedReason}`] : []),
    `   Key:  ${key}`,
  ];
}

/** What added automations delivered; empty when there is nothing to list. */
function resultBlock({ results = [] }: AdvisorReport): string[] {
  if (results.length === 0) return [];
  return [
    "",
    "Results of automations added in the last 60 days.",
    "",
    ...results.flatMap(resultLines),
  ];
}

/** @param workspaceFlag - `--workspace <path>` for printed commands, when not the default */
export function renderAdvisor(report: AdvisorReport, workspaceFlag = ""): string {
  const open = report.findings.filter((finding) => finding.status === "open").length;
  const counted = open === 1 ? "1 open finding" : `${open === 0 ? "No" : open} open findings`;
  return [
    `${counted} in the last ${report.windowDays} days.`,
    ...report.findings.flatMap(findingLines),
    ...(open > 0
      ? [
          "",
          "Hide a finding with: devintern worker advise dismiss <key> [--reason <text>]",
          "After fixing one:    devintern worker advise fixed <key>",
        ]
      : []),
    ...opportunityBlock(report, workspaceFlag),
    ...resultBlock(report),
    ...(report.skipped.length > 0
      ? ["", `Not enough data: ${report.skipped.map(skippedText).join(", ")}`]
      : []),
  ].join("\n");
}

export const ADVISE_SPEC: CommandSpec = {
  usage: "advise [--all]",
  route: "GET /api/advisor",
  description:
    "Recurring problems in how this workspace runs, found from its recorded history, automations, connections and worker features worth trying, and what added automations delivered.",
  options: { all: { type: "boolean" } },
  optionHelp: ["  --all               Also list dismissed, fixed and resolved ones"],
  positionals: { min: 0, max: 0 },
  run: (data, values) => ({
    response: handleAdvisor(data, new URLSearchParams(values.all ? { all: "true" } : {})),
    render: (report: AdvisorReport) =>
      renderAdvisor(report, workspaceFlagFor(workspaceConfigPath(data.workspaceDir))),
  }),
};

/** Extra help of `advise`: its subcommands that write. */
export const ADVISE_SUBCOMMAND_HELP = [
  "",
  "Subcommands that change the state of a finding, opportunity or result:",
  "  advise dismiss <key> [--reason <text>]  Hide a finding until it gets much worse or comes back,",
  "                                          or anything else for good",
  "  advise fixed <key>                      Mark a finding as fixed: only later runs count for it",
  "  advise reopen <key>                     Show a dismissed or fixed one again",
];
