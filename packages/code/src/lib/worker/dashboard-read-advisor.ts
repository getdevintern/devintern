/** `devintern worker advise`: the read command's spec and its text output. */

import { ADVISOR_CHECKS } from "../advisor/checks/index";
import type { AdvisorEvidence, AdvisorFinding, AdvisorReport } from "../advisor/types";
import { handleAdvisor } from "../observability/dashboard-advisor";
import type { CommandSpec } from "./dashboard-read-cli";

const DOCS_ORIGIN = "https://devintern.com";

function iconOf({ status, severity }: AdvisorFinding): string {
  if (status === "dismissed") return "🔕";
  if (status === "resolved") return "✅";
  return severity === "warning" ? "⚠️ " : "ℹ️ ";
}

function evidenceLines(evidence: readonly AdvisorEvidence[]): string[] {
  const runs = evidence.flatMap((item) => ("runId" in item ? [`#${item.runId}`] : []));
  return runs.length > 0 ? [`   Runs: ${runs.join(", ")}`] : [];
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
    ...(open && nextStep ? [`   Next: ${nextStep}`] : []),
    ...(finding.docsPath ? [`   Docs: ${DOCS_ORIGIN}${finding.docsPath}`] : []),
    `   Key:  ${finding.key}`,
  ];
}

export function renderAdvisor(report: AdvisorReport): string {
  const open = report.findings.filter((finding) => finding.status === "open").length;
  const counted = open === 1 ? "1 open finding" : `${open === 0 ? "No" : open} open findings`;
  return [
    `${counted} in the last ${report.windowDays} days.`,
    ...report.findings.flatMap(findingLines),
    ...(report.skipped.length > 0
      ? [
          "",
          `Not enough data: ${report.skipped.map(({ check, reason }) => `${check} (${reason})`).join(", ")}`,
        ]
      : []),
    ...(open > 0
      ? ["", "Hide a finding with: devintern worker advise dismiss <key> [--reason <text>]"]
      : []),
  ].join("\n");
}

export const ADVISE_SPEC: CommandSpec = {
  usage: "advise [--all]",
  route: "GET /api/advisor",
  description: "Recurring problems in how this workspace runs, found from its recorded history.",
  options: { all: { type: "boolean" } },
  optionHelp: ["  --all               Also list dismissed and resolved findings"],
  positionals: { min: 0, max: 0 },
  run: (data, values) => ({
    response: handleAdvisor(data, new URLSearchParams(values.all ? { all: "true" } : {})),
    render: renderAdvisor,
  }),
};

/** Extra help of `advise`: its subcommands that write. */
export const ADVISE_SUBCOMMAND_HELP = [
  "",
  "Subcommands that change a finding's state:",
  "  advise dismiss <key> [--reason <text>]  Hide a finding until it gets 1.5 times worse",
  "  advise reopen <key>                     Show a dismissed finding again",
];
