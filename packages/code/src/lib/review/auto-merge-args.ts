/**
 * Command line of `devintern auto-merge`: its flags, help text, and usage
 * errors. Running the command lives in `cli.ts`.
 */

import { resolveWorkspaceDir } from "../workspace/paths";
import type { AutoMergePolicy } from "./auto-merge-types";
import { resolveRulesFilePath } from "./merge-safety-rules";

/** Passed in by the caller, so importing this module does not load the merge gate. */
type MergeGateModule = typeof import("./merge-gate");

/** Flags of `devintern auto-merge`, parsed. */
interface AutoMergeCommandArgs {
  prUrl?: string;
  expectedHeadSha?: string;
  dryRun: boolean;
  lastAttempt: boolean;
  /** Worker-internal: the CI wait the PR already shows. */
  ciWaitPosted?: string;
  verbose: boolean;
  policy: AutoMergePolicy;
}

function printAutoMergeHelp(defaultLabel: string, defaultMergedLabel: string): void {
  console.log("Usage: devintern auto-merge <pr-url> [options]");
  console.log("");
  console.log("Merge a GitHub pull request when it is green, conflict-free, and safe:");
  console.log("code PRs need at least one passing CI check (safe-path-only PRs do not);");
  console.log("PRs that only touch --safe-path globs merge without an agent run; other");
  console.log("PRs merge only when the agent's merge-safety review says so. A");
  console.log("--deny-path hit (or a built-in one such as .github/**) never merges, and a");
  console.log("--review-path hit always goes to the review, even if it is also a safe path.");
  console.log("");
  console.log("Options:");
  console.log("  --safe-path <glob>     Safe-to-merge glob (repeatable), e.g. 'docs/**'");
  console.log("  --deny-path <glob>     Never-merge glob (repeatable)");
  console.log("  --review-path <glob>   Always-review glob, never safe (repeatable)");
  console.log("  --no-review            Skip the agent review; only safe-path PRs merge");
  console.log(
    "  --require-checks       Code PRs need at least one passing CI check (failing or pending checks always block)",
  );
  console.log(
    "  --require-approval     Wait until the base branch's required reviews are met, even if this credential could bypass them",
  );
  console.log("  --method <m>           merge | squash | rebase (default: squash)");
  console.log(
    "  --policy <p>           Review rubric: strict | standard | relaxed | custom (default: strict)",
  );
  console.log("  --rules=<text>         custom policy: the rubric text");
  console.log(
    "  --rules-file <path>    custom policy: rubric file, read on each review (relative to the workspace home)",
  );
  console.log("  --review-instructions <text>  Extra repo-specific rules for the review");
  console.log(
    `  --review-label <name>  Label for PRs left open for a human (default: ${defaultLabel})`,
  );
  console.log("  --no-review-label      Don't label PRs left open");
  console.log(
    `  --merged-label <name>  Label for PRs auto-merge merged (default: ${defaultMergedLabel})`,
  );
  console.log("  --no-merged-label      Don't label merged PRs");
  console.log(
    "  --dry-run              Evaluate every gate, including the review, but don't merge",
  );
  console.log("  -v, --verbose          Enable verbose logging");
  console.log("  -h, --help             Display this help message");
  console.log("");
  console.log("Examples:");
  console.log(
    "  devintern auto-merge https://github.com/owner/repo/pull/123 --safe-path '**/*.md' --dry-run",
  );
}

/** A flag's value; `undefined` (with exit code 1) when missing or not a valid choice. */
function takeFlagValue<T extends string>(
  flag: string,
  value: string | undefined,
  choices?: readonly T[],
): T | undefined {
  if (!value || value.startsWith("-")) {
    console.error(`Error: ${flag} requires a value`);
    process.exitCode = 1;
    return undefined;
  }
  if (choices && !(choices as readonly string[]).includes(value)) {
    console.error(`Error: ${flag} must be one of ${choices.join(", ")}`);
    process.exitCode = 1;
    return undefined;
  }
  return value as T;
}

/** Parse `devintern auto-merge` flags; `undefined` on a usage error (exit code set). Exported for tests. */
export function parseAutoMergeArgs(
  args: string[],
  gate: MergeGateModule,
  workspaceDir: string = resolveWorkspaceDir(),
): AutoMergeCommandArgs | undefined {
  const parsed = parseAutoMergeFlags(args, gate, workspaceDir);
  return parsed && checkCustomRulesUsage(parsed);
}

/** `--flag=<text>` options; `=` form because the text may start with "-". */
const AUTO_MERGE_TEXT_FLAGS = [
  ["--review-instructions=", "reviewInstructions"],
  ["--rules=", "rules"],
] as const;

/** Apply a `--flag=<text>` option; `false` when `arg` is not one. Empty text adds nothing. */
function applyTextFlag(arg: string, policy: AutoMergePolicy): boolean {
  for (const [prefix, key] of AUTO_MERGE_TEXT_FLAGS) {
    if (arg.startsWith(prefix)) {
      policy[key] = arg.slice(prefix.length);
      return true;
    }
  }
  return false;
}

/** The list a repeatable `--safe-path` / `--deny-path` / `--review-path` flag appends to. */
function pathListFlag(arg: string, policy: AutoMergePolicy): string[] | undefined {
  if (arg === "--safe-path") return policy.safePaths;
  if (arg === "--deny-path") return policy.denyPaths;
  if (arg === "--review-path") return (policy.reviewPaths ??= []);
  return undefined;
}

/** The policy requirement a `--require-checks` / `--require-approval` flag turns on. */
function requirementFlag(arg: string): "requireChecks" | "requireApproval" | undefined {
  if (arg === "--require-checks") return "requireChecks";
  if (arg === "--require-approval") return "requireApproval";
  return undefined;
}

/** The policy label a `--review-label` / `--merged-label` flag (or its `--no-` form) sets. */
function labelFlag(
  arg: string,
): { key: "reviewLabel" | "mergedLabel"; disable: boolean } | undefined {
  const disable = arg.startsWith("--no-");
  const name = disable ? arg.slice("--no-".length) : arg.slice("--".length);
  if (name === "review-label") return { key: "reviewLabel", disable };
  if (name === "merged-label") return { key: "mergedLabel", disable };
  return undefined;
}

/** Validates and stores a flag's value; `false` (usage error printed, exit code set) when it is unusable. */
type FlagValueSetter = (value: string | undefined) => boolean;

/** A setter for a flag whose value `takeFlagValue` validates. */
function flagValueSetter<T extends string>(
  flag: string,
  store: (value: T) => void,
  choices?: readonly T[],
): FlagValueSetter {
  return (raw) => {
    const value = takeFlagValue(flag, raw, choices);
    if (value === undefined) return false;
    store(value);
    return true;
  };
}

/**
 * The space form of `--review-instructions`: the next token is the text. One
 * starting with "-" is ambiguous with a flag, so it must use the `=` form
 * instead.
 */
function reviewInstructionsSetter(policy: AutoMergePolicy): FlagValueSetter {
  return (value) => {
    if (!value || value.startsWith("-")) {
      console.error(
        "Error: --review-instructions requires a value (use --review-instructions=<text> for text starting with '-')",
      );
      process.exitCode = 1;
      return false;
    }
    policy.reviewInstructions = value;
    return true;
  };
}

/** The setter for a flag that takes the next argument as its value; `undefined` when `arg` is not one. */
function valueFlag(
  arg: string,
  parsed: AutoMergeCommandArgs,
  gate: MergeGateModule,
  workspaceDir: string,
): FlagValueSetter | undefined {
  const { policy } = parsed;
  const pathList = pathListFlag(arg, policy);
  if (pathList) return flagValueSetter(arg, (value) => pathList.push(value));
  const label = labelFlag(arg);
  if (label && !label.disable) {
    return flagValueSetter(arg, (value) => (policy[label.key] = value));
  }
  switch (arg) {
    case "--expected-head":
      return flagValueSetter(arg, (value) => (parsed.expectedHeadSha = value));
    case "--method":
      return flagValueSetter(arg, (value) => (policy.method = value), gate.AUTO_MERGE_METHODS);
    case "--policy":
      return flagValueSetter(
        arg,
        (value) => (policy.reviewPolicy = value),
        gate.MERGE_SAFETY_POLICIES,
      );
    case "--rules-file":
      // Relative to the workspace home, never the current (repo) directory.
      return flagValueSetter(
        arg,
        (value) => (policy.rulesFile = resolveRulesFilePath(value, workspaceDir)),
      );
    case "--review-instructions":
      return reviewInstructionsSetter(policy);
    default:
      return undefined;
  }
}

/** Apply a flag that takes no separate value; `false` when `arg` is not one. */
function applySwitch(arg: string, parsed: AutoMergeCommandArgs): boolean {
  const { policy } = parsed;
  const requirement = requirementFlag(arg);
  const label = labelFlag(arg);
  if (requirement) {
    policy[requirement] = true;
  } else if (label?.disable) {
    policy[label.key] = "";
  } else if (arg === "--no-review") {
    policy.review = false;
  } else if (arg === "--no-recheck-on-push") {
    // Worker-internal: the PR is not re-checked after new commits (status comment wording).
    policy.recheckOnPush = false;
  } else if (arg === "--dry-run") {
    parsed.dryRun = true;
  } else if (arg.startsWith("--ci-wait-posted=")) {
    // Worker-internal: the same CI wait is not re-posted to the PR.
    parsed.ciWaitPosted = arg.slice("--ci-wait-posted=".length);
  } else if (arg === "--last-attempt") {
    // Worker-internal: a failure on this attempt is stated on the PR.
    parsed.lastAttempt = true;
  } else if (arg === "-v" || arg === "--verbose") {
    parsed.verbose = true;
  } else {
    return applyTextFlag(arg, policy);
  }
  return true;
}

function parseAutoMergeFlags(
  args: string[],
  gate: MergeGateModule,
  workspaceDir: string,
): AutoMergeCommandArgs | undefined {
  const parsed: AutoMergeCommandArgs = {
    dryRun: false,
    lastAttempt: false,
    verbose: false,
    policy: {
      safePaths: [],
      denyPaths: [],
      reviewPaths: [],
      review: true,
      method: "squash",
      reviewLabel: gate.DEFAULT_AUTO_MERGE_REVIEW_LABEL,
      mergedLabel: gate.DEFAULT_AUTO_MERGE_MERGED_LABEL,
      reviewPolicy: gate.DEFAULT_MERGE_SAFETY_POLICY,
    },
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--help" || arg === "-h") {
      printAutoMergeHelp(
        gate.DEFAULT_AUTO_MERGE_REVIEW_LABEL,
        gate.DEFAULT_AUTO_MERGE_MERGED_LABEL,
      );
      process.exit(0);
    }
    const setValue = valueFlag(arg, parsed, gate, workspaceDir);
    if (setValue) {
      if (!setValue(args[++i])) return undefined;
    } else if (!applySwitch(arg, parsed) && !arg.startsWith("-")) {
      parsed.prUrl = arg;
    }
  }
  return parsed;
}

/** `parsed`, or `undefined` (exit code set) when the custom-rules flags conflict. */
function checkCustomRulesUsage(parsed: AutoMergeCommandArgs): AutoMergeCommandArgs | undefined {
  const usageError = customRulesUsageError(parsed.policy);
  if (!usageError) return parsed;
  console.error(`Error: ${usageError}`);
  process.exitCode = 1;
  return undefined;
}

/** `--policy custom` needs exactly one rules source; rules need `--policy custom`. */
function customRulesUsageError(policy: AutoMergePolicy): string | undefined {
  const sources = [policy.rules?.trim(), policy.rulesFile].filter(Boolean).length;
  if (policy.reviewPolicy === "custom") {
    if (sources === 1) return undefined;
    return sources === 0
      ? "--policy custom requires --rules=<text> or --rules-file <path>"
      : "use only one of --rules and --rules-file";
  }
  if (policy.rules !== undefined || policy.rulesFile !== undefined) {
    return "--rules and --rules-file require --policy custom";
  }
  return undefined;
}
