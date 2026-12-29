import { GitPullRequest } from "lucide-react";

import { PrLink } from "@/components/plans/PrLink";
import { prName } from "@/lib/plan-waits";
import type { MergeWait } from "@/lib/plan-waits";

/** The open PRs a person has to merge before the plan's pending tasks start. */
export function MergeWaits({ waits }: { waits: MergeWait[] }) {
  if (waits.length === 0) return null;
  return (
    <ul
      aria-label="Waiting for a merge"
      data-testid="merge-waits"
      className="space-y-1 rounded-md border border-attention-border bg-attention-subtle px-4 py-3 text-[0.8125rem]"
    >
      {waits.map(({ prUrl, task, waiting }) => (
        <li key={prUrl} className="flex items-start gap-2">
          <GitPullRequest className="mt-0.5 size-4 shrink-0 text-attention" aria-hidden="true" />
          <span className="min-w-0 break-words">
            Waiting for <PrLink url={prUrl}>{prName(prUrl)}</PrLink> ({task.title}) to merge.{" "}
            {waiting.length === 1 ? "1 task starts" : `${waiting.length} tasks start`} after it:{" "}
            {waiting.map((other) => other.localId).join(", ")}.
          </span>
        </li>
      ))}
    </ul>
  );
}
