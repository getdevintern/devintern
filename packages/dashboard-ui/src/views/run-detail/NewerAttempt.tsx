import { ExternalLink, History } from "lucide-react";

import { StatusBadge } from "@/components/shared";
import type { NewerAttempt, RunDetailResponse, RunRecord } from "@/lib/api";
import { runHash } from "@/lib/routes";
import { runPrHref } from "@/lib/run-work";

/** The newer attempt to point at from a settled run that did not succeed. */
export function newerAttemptFor(data: RunDetailResponse): NewerAttempt | undefined {
  const { status } = data.run;
  return status === "succeeded" || status === "in_progress" ? undefined : data.newerAttempt;
}

/** Whether a newer attempt already did, or is doing, the work a retry would repeat. */
export function supersedesRetry(attempt: NewerAttempt | undefined): boolean {
  return attempt?.status === "succeeded" || attempt?.status === "in_progress";
}

/** One line linking an older run's page to the newest attempt at the same work. */
export function NewerAttemptLine({ run, attempt }: { run: RunRecord; attempt: NewerAttempt }) {
  const prHref = runPrHref({ prUrl: attempt.prUrl, prNumber: attempt.prNumber, repo: run.repo });
  return (
    <p
      data-newer-attempt=""
      className="flex max-w-[72ch] items-start gap-2.5 text-[0.8125rem] leading-[1.5] text-foreground"
    >
      <History className="mt-0.5 size-4 shrink-0 opacity-60" aria-hidden="true" />
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <span>A newer attempt exists:</span>
        <a href={runHash(attempt.id)} className="ref-link font-medium">
          Run #{attempt.id}
        </a>
        {attempt.status === "in_progress" ? (
          <span>is in progress</span>
        ) : (
          <>
            <span aria-hidden="true">·</span>
            <StatusBadge status={attempt.status} />
          </>
        )}
        {prHref && attempt.prNumber !== undefined ? (
          <>
            <span aria-hidden="true">·</span>
            <a
              href={prHref}
              target="_blank"
              rel="noreferrer"
              className="ref-link inline-flex items-center gap-1"
            >
              PR #{attempt.prNumber}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </>
        ) : null}
      </span>
    </p>
  );
}
