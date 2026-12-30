import { FileDiff } from "lucide-react";

import { PR_STATES } from "@/components/PrStateLabel";
import { Button } from "@/components/ui/button";
import type { RunDetailResponse, RunOrigin, RunPullRequest } from "@/lib/api";
import { isDemoMode } from "@/lib/demo";
import { prDiffHash } from "@/lib/routes";
import { formatAgo } from "@/lib/utils";

/** Origins whose runs work on an existing PR rather than on a task. */
const FOLLOW_UP_ORIGINS: ReadonlySet<RunOrigin> = new Set([
  "auto_merge",
  "ci_fix",
  "conflict_resolution",
  "pr_mention",
]);

/** Opens the PR in the dashboard's own diff view, when that can show it. */
export function ViewDiffButton({ pr }: { pr: RunPullRequest }) {
  // The recorded demo holds no diffs.
  if (!pr.diffAvailable || isDemoMode()) return null;
  const target = {
    provider: pr.provider,
    repo: pr.repo,
    number: pr.prNumber,
    instance: pr.instanceUrl,
  };
  return (
    <Button variant="outline" asChild>
      <a href={prDiffHash(target)}>
        <FileDiff />
        View diff
      </a>
    </Button>
  );
}

/**
 * The merged or closed PR behind a follow-up run that did not succeed: nobody
 * needs to act on such a run any more.
 */
export function settledPrFor({ run, pr }: RunDetailResponse): RunPullRequest | undefined {
  if (!pr || pr.state === "open" || !FOLLOW_UP_ORIGINS.has(run.origin)) return undefined;
  const stopped =
    run.status === "failed" || run.status === "escalated" || run.status === "deferred";
  return stopped ? pr : undefined;
}

/** One line saying how the run's PR ended. */
export function SettledPrLine({ pr }: { pr: RunPullRequest }) {
  const { icon: Icon } = PR_STATES[pr.state];
  const when = pr.mergedAt !== undefined ? ` ${formatAgo(pr.mergedAt)}` : "";
  return (
    <p
      data-settled-pr=""
      className="flex max-w-[72ch] items-start gap-2.5 text-[0.8125rem] leading-[1.5] text-foreground"
    >
      <Icon className="mt-0.5 size-4 shrink-0 opacity-60" aria-hidden="true" />
      <span>{pr.state === "merged" ? `This PR was merged${when}.` : "This PR was closed."}</span>
    </p>
  );
}
