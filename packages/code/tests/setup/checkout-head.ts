import { spawnSync } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";

/** The commit a checkout has checked out. */
export interface CheckoutHead {
  /** Top-level directory of the checkout, as git reports it. */
  root: string;
  commit: string;
}

export interface HeadMoveReport {
  /** Whether a git command started by the tests can have moved HEAD. */
  causedByTests: boolean;
  message: string;
}

/**
 * Git subcommands that can change which commit HEAD resolves to. Ones the
 * product mostly runs to read (`branch`, `symbolic-ref`) are left out: they
 * would blame the tests for another process's commit.
 */
const HEAD_MOVING_COMMANDS = new Set([
  "am",
  "checkout",
  "cherry-pick",
  "commit",
  "merge",
  "pull",
  "rebase",
  "reset",
  "revert",
  "switch",
  "update-ref",
]);

/** HEAD of the checkout containing `cwd`; undefined outside a git checkout or before its first commit. */
export function checkoutHead(cwd: string): CheckoutHead | undefined {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel", "--verify", "HEAD"], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) return undefined;
  const [root, commit] = result.stdout.trim().split("\n");
  return root && commit ? { root, commit } : undefined;
}

/** The fields used here of one `GIT_TRACE2_EVENT` line. */
interface TraceEvent {
  event: string;
  /** Unique per git process. */
  sid: string;
  argv?: string[];
  name?: string;
  worktree?: string;
}

function parseTraceEvent(line: string): TraceEvent | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && "event" in value && "sid" in value
      ? (value as TraceEvent)
      : undefined;
  } catch {
    // A git process killed while writing leaves a partial line.
    return undefined;
  }
}

/** The traced commands that ran in the checkout at `root` and can move its HEAD. */
async function headMovingCommands(traceFile: string, root: string): Promise<string[]> {
  if (!existsSync(traceFile)) return [];
  const argvs = new Map<string, string[]>();
  const names = new Map<string, string>();
  const inCheckout = new Set<string>();
  for await (const line of createInterface({ input: createReadStream(traceFile) })) {
    const event = parseTraceEvent(line);
    if (event?.event === "start" && event.argv) argvs.set(event.sid, event.argv);
    if (event?.event === "cmd_name" && event.name) names.set(event.sid, event.name);
    if (event?.event === "def_repo" && event.worktree === root) inCheckout.add(event.sid);
  }
  return [...inCheckout]
    .filter((sid) => HEAD_MOVING_COMMANDS.has(names.get(sid) ?? ""))
    .map((sid) => (argvs.get(sid) ?? ["git", names.get(sid) ?? ""]).join(" "));
}

/**
 * Describe a HEAD move between two snapshots of the checkout the tests run in.
 *
 * @param traceFile - `GIT_TRACE2_EVENT` output of every git command the tests ran
 * @returns undefined when HEAD did not move, or outside a git checkout
 */
export async function headMoveReport(
  before: CheckoutHead | undefined,
  after: CheckoutHead | undefined,
  traceFile: string,
): Promise<HeadMoveReport | undefined> {
  if (!before || !after || before.commit === after.commit) return undefined;
  const move = `HEAD of ${before.root} moved from ${before.commit} to ${after.commit}`;
  const commands = await headMovingCommands(traceFile, before.root);
  if (commands.length === 0) {
    return {
      causedByTests: false,
      message: `⚠️  ${move} during the run, but not by a git command of the tests.`,
    };
  }
  return {
    causedByTests: true,
    message:
      `❌ Tests changed the real checkout: ${move}.\n` +
      "Give the code under test a temporary repository as `cwd`, or mock its git calls. " +
      "Git commands the tests ran in this checkout:\n" +
      commands.map((command) => `   ${command}`).join("\n") +
      `\nTo restore the old commit and keep your files: git reset --soft ${before.commit}`,
  };
}
