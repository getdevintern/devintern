import { GitMerge, GitPullRequest, GitPullRequestClosed } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import type { StatusTone } from "@/components/shared";
import { Badge } from "@/components/ui/badge";
import type { RunPullRequest } from "@/lib/api";

export const PR_STATES: Record<
  RunPullRequest["state"],
  { label: string; tone: StatusTone; icon: LucideIcon }
> = {
  open: { label: "Open", tone: "success", icon: GitPullRequest },
  merged: { label: "Merged", tone: "info", icon: GitMerge },
  closed: { label: "Closed", tone: "neutral", icon: GitPullRequestClosed },
};

/** The PR's state; `named` adds its number where the heading is not the PR itself. */
export function PrStateLabel({
  pr,
  named,
  tone,
}: {
  pr: Pick<RunPullRequest, "state" | "prNumber">;
  named: boolean;
  /** Overrides the state's own tone, where the state is a problem. */
  tone?: StatusTone;
}) {
  const { label, tone: stateTone, icon: Icon } = PR_STATES[pr.state];
  return (
    <span data-pr-state={pr.state} className="inline-flex items-center gap-1.5">
      <span className={named ? "text-[0.8125rem] text-muted-foreground" : "sr-only"}>
        {named ? `PR #${pr.prNumber}` : "Pull request state:"}
      </span>
      <Badge variant={tone ?? stateTone}>
        <Icon aria-hidden="true" />
        {label}
      </Badge>
    </span>
  );
}
