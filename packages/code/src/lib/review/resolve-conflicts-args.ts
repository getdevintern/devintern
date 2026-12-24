/**
 * Command line of `devintern resolve-conflicts`: its flags and help text.
 * Running the command lives in `cli.ts`.
 */

/** Flags of `devintern resolve-conflicts`, parsed. */
interface ResolveConflictsCommandArgs {
  prUrl?: string;
  noPush: boolean;
  verbose: boolean;
  /** Worker-internal: the PR head commit the sync was planned for. */
  expectedHeadSha?: string;
  /** Worker-internal: the base commit the sync was planned for. */
  expectedBaseSha?: string;
}

function printResolveConflictsHelp(): void {
  console.log("Usage: devintern resolve-conflicts <pr-url> [options]");
  console.log("");
  console.log("Merge the PR's base branch into its branch, resolving merge");
  console.log("conflicts with the agent when needed, then push (never forced).");
  console.log("");
  console.log("Arguments:");
  console.log("  pr-url         GitHub PR or GitLab MR URL");
  console.log("");
  console.log("Options:");
  console.log("  --no-push      Resolve and commit locally but don't push");
  console.log("  -v, --verbose  Enable verbose logging");
  console.log("  -h, --help     Display this help message");
}

/** Parse `devintern resolve-conflicts` flags. */
export function parseResolveConflictsArgs(args: string[]): ResolveConflictsCommandArgs {
  const parsed: ResolveConflictsCommandArgs = { noPush: false, verbose: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-push") {
      parsed.noPush = true;
    } else if (arg === "--expected-head") {
      parsed.expectedHeadSha = args[++i];
    } else if (arg === "--expected-base") {
      parsed.expectedBaseSha = args[++i];
    } else if (arg === "-v" || arg === "--verbose") {
      parsed.verbose = true;
    } else if (arg === "--help" || arg === "-h") {
      printResolveConflictsHelp();
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      parsed.prUrl = arg;
    }
  }
  return parsed;
}
