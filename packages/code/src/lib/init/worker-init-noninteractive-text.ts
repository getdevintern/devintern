/**
 * Text rendering of the `worker init --non-interactive` report (the `--json`
 * document is the report itself).
 */

import { renderPendingSignIn } from "../account/cli";
import { WORKER_PILOT_OFFER, signInCommand } from "../account/worker-pilot";
import {
  humanNextStep,
  humanNextSteps,
  humanText,
  renderNextSteps,
} from "../observability/next-steps-text";
import type {
  CheckStatus,
  InitCheck,
  NonInteractiveInitReport,
} from "./worker-init-noninteractive";

const STATUS_ICON: Record<CheckStatus, string> = {
  pass: "✅",
  warn: "⚠️ ",
  action: "👉",
  fail: "❌",
  skipped: "⏭️ ",
};

const TOKEN_SOURCE_LABEL = {
  env: "the environment (GITHUB_TOKEN)",
  "env-file": "an env file",
  gh: "the GitHub CLI (`gh auth token`)",
} as const;
/** Checks about this machine rather than the input: the agent CLI and its sandbox. */
const HOST_CHECKS = new Set(["harness", "sandbox"]);
/** Next steps that fix a host check. */
const HOST_STEPS = new Set(["install-agent", "sign-in-agent", "fix-sandbox"]);

/**
 * `items` with the host problems first, the rest in their original order.
 * Text only: the `--json` document keeps the report's order.
 */
function hostProblemsFirst<T>(items: readonly T[], isHostProblem: (item: T) => boolean): T[] {
  return [...items.filter(isHostProblem), ...items.filter((item) => !isHostProblem(item))];
}

function joinLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

/**
 * Distinct connect targets still required by the report's action checks and
 * next steps. A tracker target comes first, then GitHub when a repository or
 * GitHub credential still needs a person.
 */
function pendingConnectTargets(report: NonInteractiveInitReport): string[] {
  const actions = report.checks.filter((check) => check.status === "action");
  const credentialsAction = actions.some((check) => check.name === "credentials");
  const targets: string[] = [];
  const add = (target: string) => {
    if (!targets.includes(target)) targets.push(target);
  };
  const hasStep = (id: string) => report.nextSteps.some((step) => step.id === id);
  if (hasStep("jira_authorize") || (credentialsAction && report.tracker === "jira")) add("Jira");
  if (hasStep("linear_authorize") || (credentialsAction && report.tracker === "linear")) {
    add("Linear");
  }
  if (
    actions.some((check) => check.name === "repo" || check.name === "github-credential") ||
    hasStep("github_authorize") ||
    (credentialsAction && report.tracker === "github")
  ) {
    add("GitHub");
  }
  return targets;
}

/** Closing line when only actions (steps for a person) remain. */
function actionRequiredClosingLine(report: NonInteractiveInitReport): string {
  const actions = report.checks.filter((check) => check.status === "action");
  const signIn =
    actions.some((check) => check.name === "entitlement") ||
    report.nextSteps.some((step) => step.id === "sign-in");
  const targets = pendingConnectTargets(report);
  const agent = actions.some((check) => check.name === "harness");
  if (targets.length > 0 || agent) {
    const left = [
      ...(signIn ? ["sign in"] : []),
      ...(targets.length > 0 ? [`connect ${joinLabels(targets)}`] : []),
      ...(agent ? ["sign the agent CLI in"] : []),
    ];
    return (
      `👉 Configuration saved. Left for you: ${left.join(", then ")} ` +
      "(see the next steps above), then `devintern worker doctor`."
    );
  }
  const signInStep = report.nextSteps.find((step) => step.id === "sign-in");
  const how = report.signIn
    ? `open the address above and sign in (if the page asks for a code, enter ${report.signIn.confirmationCode}), then run \`${report.signIn.complete}\` on this host`
    : `run \`${signInStep ? humanNextStep(signInStep).command : signInCommand()}\``;
  const then =
    report.start?.result === "after_sign_in"
      ? "; that also installs and starts the worker service"
      : ", then `devintern worker doctor`";
  return (
    `👉 Configuration saved. One step left: sign in to begin your ${WORKER_PILOT_OFFER}: ` +
    `${how}${then}.`
  );
}

/** Last line of the text report: ready, only sign-in left, or failed checks to fix. */
function closingLine(report: NonInteractiveInitReport, failed: InitCheck[]): string {
  const started = report.start?.result === "installed";
  const running = report.service?.result === "running";
  const serviceNote = started
    ? running
      ? " The worker is running as a background service."
      : " The background service is installed; the worker is still starting."
    : " Nothing was started or installed.";
  if (report.result === "success") {
    return `✅ Worker setup complete.${serviceNote}`;
  }
  if (report.result === "unchanged") {
    return (
      "✅ Worker setup unchanged: the workspace already had this setup and every check passed." +
      (started ? serviceNote : "")
    );
  }
  if (report.result === "action_required") return actionRequiredClosingLine(report);
  return `❌ Worker setup incomplete: ${failed.length} check(s) failed${report.persisted ? "" : "; nothing was saved"}. Follow the next steps above, then re-run the same command.`;
}

/** Human-readable rendering of the report. */
export function renderNonInteractiveReport(report: NonInteractiveInitReport): string[] {
  const lines: string[] = [];
  if (report.error) {
    lines.push(`❌ ${report.error}`);
    for (const step of humanNextSteps(report.nextSteps)) {
      lines.push(`   ${step.message}: ${step.command}`);
    }
    return lines;
  }
  lines.push("", "Checks:");
  const checks = hostProblemsFirst(
    report.checks,
    (check) => HOST_CHECKS.has(check.name) && check.status !== "pass" && check.status !== "skipped",
  );
  for (const check of checks) {
    lines.push(`  ${STATUS_ICON[check.status]} ${check.name}: ${check.message}`);
    if (check.hint) lines.push(`     → ${humanText(check.hint)}`);
  }
  if (report.tokenSource) {
    lines.push("", `🔑 GitHub token from ${TOKEN_SOURCE_LABEL[report.tokenSource]}.`);
  }
  if (report.signIn) {
    lines.push("", `🔑 Sign in to begin your ${WORKER_PILOT_OFFER}:`);
    for (const line of renderPendingSignIn(report.signIn)) lines.push(`   ${line}`);
  }
  if (report.nextSteps.length > 0) {
    lines.push(
      "",
      "Next steps:",
      ...renderNextSteps(
        hostProblemsFirst(report.nextSteps, (step) => HOST_STEPS.has(step.id)),
        { indent: "  " },
      ),
    );
  }
  for (const warning of report.warnings) lines.push("", `⚠️  ${warning}`);
  const failed = report.checks.filter((check) => check.status === "fail");
  lines.push("", closingLine(report, failed));
  return lines;
}
