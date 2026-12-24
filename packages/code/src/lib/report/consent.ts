/**
 * The questions and advice `devintern report` shows before sending: the
 * security flag, the attached run, description quality, and upgrading.
 */

import { getLatestCliVersion, isNewerVersion, shouldSkipUpdateCheck } from "@devintern/utils";
import { stripAnsi } from "../observability/worker-logs";
import type { ReportRunSummary } from "./types";

/** Ask one question; null on EOF. */
export type Ask = (question: string) => Promise<string | null>;

const MIN_DESCRIPTION_WORDS = 20;
const UPDATE_CHECK_TIMEOUT_MS = 1500;

export const SECURITY_NOTICE =
  "🔒 Security reports are handled privately. Please don't post the details publicly, such as in a GitHub issue.";

/** Ask whether this is a security issue. Default no. */
export async function askSecurityIssue(ask: Ask): Promise<boolean> {
  const answer = (await ask("Is this a security issue? (y/N) "))?.trim().toLowerCase();
  return answer === "y" || answer === "yes";
}

/** Ask whether the run picked for the user belongs to this report. Default yes. */
export async function askAttachRun(ask: Ask): Promise<boolean> {
  const answer = (await ask("Attach this run? It should be related to the problem (Y/n) "))
    ?.trim()
    .toLowerCase();
  return answer !== "n" && answer !== "no";
}

/** The prompts shown above the interactive description input. */
export function descriptionTemplate(security: boolean): string {
  return [
    "Please cover:",
    "  - What happened",
    "  - What you expected",
    "  - Steps to reproduce",
    ...(security ? ["  - Affected component or behavior"] : []),
  ].join("\n");
}

/** Lowercased words, ignoring punctuation. */
function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** A warning for a description unlikely to be actionable, or null. Advisory only. */
export function descriptionWarning(title: string, description: string): string | null {
  const described = words(description);
  if (described.join(" ") === words(title).join(" ")) {
    return "⚠️  The description only repeats the title. Say what happened, what you expected, and how to reproduce it.";
  }
  if (described.length < MIN_DESCRIPTION_WORDS) {
    return "⚠️  The description is very short. Reports that say what happened, what you expected, and how to reproduce it are much easier to fix.";
  }
  return null;
}

/** One terminal-safe line, bounded. */
function oneLine(text: string): string {
  // oxlint-disable-next-line no-control-regex -- task titles are untrusted terminal output
  const clean = stripAnsi(text)
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .trim();
  return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
}

/** Preview lines identifying the attached run. The title is local only. */
export function describeRun(run: ReportRunSummary, title: string | null): string[] {
  return [
    ...(title ? [`      task: ${oneLine(title)} (shown here only, not sent)`] : []),
    `      status: ${run.status}`,
    ...(run.reason ? [`      reason: ${oneLine(run.reason)}`] : []),
    ...(run.startedAt ? [`      started: ${run.startedAt}`] : []),
  ];
}

/**
 * Advice to upgrade when a newer CLI is published, or null. Uses the shared
 * update-check cache and waits at most briefly for the registry.
 */
export async function upgradeHint(
  currentVersion: string,
  options: {
    env?: NodeJS.ProcessEnv;
    latestVersion?: typeof getLatestCliVersion;
  } = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  if (shouldSkipUpdateCheck({ argv: [], env })) return null;
  if (!currentVersion || currentVersion === "0.0.0") return null;
  const latest = await (options.latestVersion ?? getLatestCliVersion)({
    packageName: "@getdevintern/code",
    fetchTimeoutMs: UPDATE_CHECK_TIMEOUT_MS,
  });
  if (!latest || !isNewerVersion(latest, currentVersion)) return null;
  return `⬆  You are on ${currentVersion}, latest is ${latest}; consider upgrading and checking if the problem persists.`;
}
