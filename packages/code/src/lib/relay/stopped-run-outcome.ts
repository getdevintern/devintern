/**
 * What a stopped delegated run left on the code host, in the words the Linear
 * session gets back.
 *
 * A stop can land while the run is pushing or opening its pull request, so the
 * run record alone is not enough: a push that was started is checked against
 * the remote branch, and a missing pull request is looked up by that branch.
 * Everything here runs after the task process has exited.
 */

import type { BranchReader } from "../code-host/branch-reader";
import type { ChangeRequestIdentity, OpenChangeRequest } from "../code-host/provider";
import type { RunPush, RunRecord } from "../state/run-types";

/** Upper bound on all code-host reads for one stop; the answer waits for them. */
const LOOKUP_TIMEOUT_MS = 10_000;

/** How far the code host's clock may be behind this machine's when dating a pull request. */
const CLOCK_SKEW_MS = 60_000;

export interface StoppedRunDeps {
  /** Opens the stopped run's code host; absent when it cannot be read. */
  openReader?: () => Promise<BranchReader | null>;
  /** Attach a pull request found on the code host to the run that opened it. */
  recordFound?: (run: RunRecord, branch: string, change: ChangeRequestIdentity) => void;
  timeoutMs?: number;
}

type Pushed = boolean | "unknown";
/** `null`: confirmed that no pull request is open for the branch. */
type Change = OpenChangeRequest | null | "unknown";

/**
 * Whether the remote branch shows the push landed. Only a missing branch or
 * one still at its earlier commit proves it did not: a hook-fix agent may have
 * pushed an amended commit, so any other head is not known.
 */
function pushedAt(head: string | null, push: RunPush): Pushed {
  if (head === null || head === push.before) return false;
  return head === push.sha || "unknown";
}

async function inspect(
  push: RunPush,
  openReader: StoppedRunDeps["openReader"],
): Promise<{ pushed: Pushed; change: Change }> {
  const reader = await openReader?.();
  if (!reader) return { pushed: push.confirmed || "unknown", change: "unknown" };
  const [pushed, change] = await Promise.all([
    push.confirmed ||
      reader.branchHead(push.branch).then(
        (head) => pushedAt(head, push),
        () => "unknown" as const,
      ),
    reader.openChangeRequest(push.branch).catch(() => "unknown" as const),
  ]);
  return { pushed, change };
}

async function inspectWithin(push: RunPush, deps: StoppedRunDeps) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = { pushed: push.confirmed || ("unknown" as const), change: "unknown" as const };
  try {
    return await Promise.race([
      inspect(push, deps.openReader),
      new Promise<typeof gaveUp>((resolve) => {
        timer = setTimeout(() => resolve(gaveUp), deps.timeoutMs ?? LOOKUP_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.warn(
      `⚠️  [relay] could not check what the stopped run left: ${(error as Error).message}`,
    );
    return gaveUp;
  } finally {
    clearTimeout(timer);
  }
}

function describe(push: RunPush, pushed: "unknown" | true, change: null | "unknown"): string {
  const { branch } = push;
  if (change === null) {
    return pushed === true
      ? `Stopped. No pull request was opened. The branch ${branch} was already pushed.`
      : `Stopped. No pull request was opened. DevIntern could not check whether the branch ${branch} was pushed.`;
  }
  return pushed === true
    ? `Stopped. The branch ${branch} was already pushed. DevIntern could not check whether a pull request was opened.`
    : `Stopped. DevIntern could not check whether the branch ${branch} was pushed or a pull request was opened.`;
}

function recordFound(
  run: RunRecord,
  branch: string,
  change: ChangeRequestIdentity,
  deps: StoppedRunDeps,
): void {
  try {
    deps.recordFound?.(run, branch, change);
  } catch (error) {
    console.warn(`⚠️  [relay] could not record ${change.webUrl}: ${(error as Error).message}`);
  }
}

/**
 * The final message for a session whose running task was stopped. Never
 * rejects because of the code host: a failed or slow lookup is reported as
 * not known.
 *
 * @param runs - The task's runs, newest first
 * @param startedAt - When the stopped task process was started; runs from
 *   before it belong to earlier work
 * @param deps - Code-host access for the stopped run
 */
export async function stoppedRunMessage(
  runs: RunRecord[],
  startedAt: number | undefined,
  deps: StoppedRunDeps,
): Promise<string> {
  const isStopped = (run: RunRecord) =>
    startedAt !== undefined && run.startedAt >= startedAt && run.origin !== "estimate";
  const stopped = runs.filter(isStopped);
  const earlierUrl = runs.find((run) => run.prUrl && !isStopped(run))?.prUrl;
  const existing = earlierUrl ? `The existing pull request was left as is: ${earlierUrl}` : null;
  const nothingPushed = `Stopped. ${existing ?? "No pull request was opened."}`;

  const ownUrl = stopped.find((run) => run.prUrl)?.prUrl;
  if (ownUrl) return `Stopped. The pull request was left as is: ${ownUrl}`;

  const run = stopped.find((candidate) => candidate.push);
  if (!run?.push) return nothingPushed;
  const { push } = run;
  const { pushed, change } = await inspectWithin(push, deps);
  if (change !== null && change !== "unknown") {
    const { webUrl } = change.change;
    if (pushed === false && webUrl === earlierUrl) return nothingPushed;
    // Linked either way, but recording it makes it an agent PR (review runs,
    // auto-merge), so only with proof the run's push landed: the branch may
    // carry a pull request from earlier work or from a person.
    const opened =
      pushed === true &&
      change.createdAt >= run.startedAt - CLOCK_SKEW_MS &&
      !runs.some((other) => other.prUrl === webUrl);
    if (opened) recordFound(run, push.branch, change.change, deps);
    return `Stopped. The pull request was left as is: ${webUrl}`;
  }
  if (pushed === false) return nothingPushed;
  const message = describe(push, pushed, change);
  return existing ? `${message} ${existing}` : message;
}
