/**
 * Command line of `devintern address-review`: its flags, help text, and usage
 * errors. Running the command lives in `cli.ts`.
 */

import { parseMentionArg, readDashboardFeedback } from "./mention-trigger";
import type { MentionTrigger } from "./mention-trigger";

/** Flags of `devintern address-review`, parsed. */
interface AddressReviewCommandArgs {
  prUrl?: string;
  noPush: boolean;
  noReply: boolean;
  verbose: boolean;
  /** Worker-internal: file with the failing CI output to address. */
  ciFeedbackPath?: string;
  /** Worker-internal: refuse to run when the PR head is no longer this commit. */
  expectedHeadSha?: string;
  /** Worker-internal: the @mention comment or review that triggered this run. */
  mention?: MentionTrigger;
  /** Worker-internal: the PR is the worker's own, so inline comments need no mention. */
  agentPr: boolean;
}

function printAddressReviewHelp(): void {
  console.log("Usage: devintern address-review <pr-url> [options]");
  console.log("");
  console.log("Manually address pull-request or merge-request feedback using Agent");
  console.log("");
  console.log("Arguments:");
  console.log("  pr-url         GitHub PR or GitLab MR URL");
  console.log("");
  console.log("Options:");
  console.log("  --no-push      Don't push changes after fixing");
  console.log("  --no-reply     Don't react to or answer the comments on the PR");
  console.log("  -v, --verbose  Enable verbose logging");
  console.log("  -h, --help     Display this help message");
  console.log("");
  console.log("Examples:");
  console.log("  devintern address-review https://github.com/owner/repo/pull/123");
  console.log("  devintern address-review https://gitlab.com/group/project/-/merge_requests/123");
  console.log("  devintern address-review https://github.com/owner/repo/pull/123 --no-push");
}

/** Print a usage error and set exit code 1. */
function usageError(message: string): undefined {
  console.error(`Error: ${message}`);
  process.exitCode = 1;
  return undefined;
}

/** A flag's value; `undefined` (usage error reported) when missing. `expected` names it in the error. */
function takeFlagValue(
  flag: string,
  value: string | undefined,
  expected: string,
): string | undefined {
  if (!value || value.startsWith("-")) return usageError(`${flag} requires ${expected}`);
  return value;
}

/** The trigger a `--mention` value names; `undefined` (usage error reported) when it names none. */
function takeMention(value: string): MentionTrigger | undefined {
  return (
    parseMentionArg(value) ??
    readDashboardFeedback(value) ??
    usageError(
      "--mention requires <issue_comment|review_comment|review>:<id> " +
        "(or dashboard:<proposal id> with the worker's request environment)",
    )
  );
}

/** Parse `devintern address-review` flags; `undefined` on a usage error (exit code set). */
export function parseAddressReviewArgs(args: string[]): AddressReviewCommandArgs | undefined {
  const parsed: AddressReviewCommandArgs = {
    noPush: false,
    noReply: false,
    verbose: false,
    agentPr: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-push") {
      parsed.noPush = true;
    } else if (arg === "--no-reply") {
      parsed.noReply = true;
    } else if (arg === "-v" || arg === "--verbose") {
      parsed.verbose = true;
    } else if (arg === "--agent-pr") {
      parsed.agentPr = true;
    } else if (arg === "--mention") {
      parsed.mention = takeMention(args[++i] ?? "");
      if (!parsed.mention) return undefined;
    } else if (arg === "--ci-feedback") {
      parsed.ciFeedbackPath = takeFlagValue(arg, args[++i], "a file path");
      if (!parsed.ciFeedbackPath) return undefined;
    } else if (arg === "--expected-head") {
      parsed.expectedHeadSha = takeFlagValue(arg, args[++i], "a commit SHA");
      if (!parsed.expectedHeadSha) return undefined;
    } else if (arg === "--help" || arg === "-h") {
      printAddressReviewHelp();
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      parsed.prUrl = arg;
    }
  }
  return parsed;
}
