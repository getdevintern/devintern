/** `devintern worker advise`: the read command's spec and its text output. */

import { ADVISOR_CHECKS } from "../advisor/checks/index";
import type {
  AdvisorEvidence,
  AdvisorFinding,
  AdvisorReport,
  SkippedCheck,
} from "../advisor/types";
import { handleAdvisor } from "../observability/dashboard-advisor";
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

export function renderAdvisor(report: AdvisorReport): string {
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
    ...(report.skipped.length > 0
      ? ["", `Not enough data: ${report.skipped.map(skippedText).join(", ")}`]
      : []),
  ].join("\n");
}

export const ADVISE_SPEC: CommandSpec = {
  usage: "advise [--all]",
  route: "GET /api/advisor",
  description: "Recurring problems in how this workspace runs, found from its recorded history.",
  options: { all: { type: "boolean" } },
  optionHelp: ["  --all               Also list dismissed, fixed and resolved findings"],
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
  "  advise dismiss <key> [--reason <text>]  Hide a finding until it gets much worse or comes back",
  "  advise fixed <key>                      Mark a finding as fixed: only later runs count for it",
  "  advise reopen <key>                     Show a dismissed or fixed finding again",
];
