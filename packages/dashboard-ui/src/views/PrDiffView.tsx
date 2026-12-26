import { ExternalLink } from "lucide-react";

import { DiffFiles } from "@/components/pr-diff/DiffFiles";
import { PrDiscussion } from "@/components/pr-diff/PrDiscussion";
import { EmptyState } from "@/components/shared";
import { Button } from "@/components/ui/button";
import type { PrDiffResponse } from "@/lib/agent-prs";
import { prDiffQuery } from "@/lib/routes";
import type { PrDiffTarget } from "@/lib/routes";
import { useHostRead } from "@/lib/use-host-read";
import type { HostReadState } from "@/lib/use-host-read";
import { viewedStorageKey } from "@/lib/viewed-files";

type AvailableDiff = Extract<PrDiffResponse, { available: true }>;

function HostLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="ref-link">
      Open on the code host
      <ExternalLink className="size-3.5" aria-hidden="true" />
    </a>
  );
}

function TruncationNotice({ diff }: { diff: AvailableDiff }) {
  const withheld = diff.files.filter(
    (file) => file.omitted === "too-large" || file.omitted === "budget",
  ).length;
  if (!diff.moreFiles && withheld === 0) return null;
  const unlisted =
    diff.totalFiles === null
      ? `Only the first ${diff.files.length} files are listed.`
      : `${diff.totalFiles - diff.files.length} of ${diff.totalFiles} files are not listed.`;
  return (
    <p role="status" className="prd-notice">
      This diff is truncated. {diff.moreFiles ? `${unlisted} ` : ""}
      {withheld > 0
        ? `${withheld} file${withheld === 1 ? " is" : "s are"} too large to show here. `
        : ""}
      <HostLink href={diff.prUrl} />
    </p>
  );
}

function DiffBody({
  state,
  retry,
  storageKey,
}: {
  state: HostReadState<PrDiffResponse>;
  retry: () => void;
  storageKey: string;
}) {
  if (state.status === "loading") {
    return (
      <div role="status" aria-label="Loading diff" className="space-y-2">
        <div className="skeleton h-5 w-48" />
        <div className="skeleton h-40 w-full" />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <EmptyState
        title="Could not load the diff"
        body={state.error}
        action={
          <div className="flex items-center gap-3">
            <Button size="sm" variant="outline" onClick={retry}>
              Retry
            </Button>
            {state.prUrl ? <HostLink href={state.prUrl} /> : null}
          </div>
        }
      />
    );
  }
  const diff = state.data;
  if (!diff.available) {
    return (
      <EmptyState
        title="Diff not available"
        body={diff.reason}
        action={<HostLink href={diff.prUrl} />}
      />
    );
  }
  if (diff.files.length === 0) {
    return (
      <EmptyState
        title="No changed files"
        body="This pull request has no file changes."
        action={<HostLink href={diff.prUrl} />}
      />
    );
  }
  return (
    <DiffFiles
      files={diff.files}
      storageKey={storageKey}
      link={<HostLink href={diff.prUrl} />}
      notice={<TruncationNotice diff={diff} />}
    />
  );
}

/** One agent PR's diff, read in place. Read-only: reviewing happens on the host. */
export default function PrDiffView({ target }: { target: PrDiffTarget }) {
  const query = prDiffQuery(target);
  const { state, retry } = useHostRead<PrDiffResponse>(`/api/agent-prs/diff?${query}`);
  return (
    <div className="prd-view">
      <h2 className="section-title mb-3">
        <span className="subtle-text">{target.repo}</span> #{target.number}
      </h2>
      <PrDiscussion url={`/api/agent-prs/discussion?${query}`} />
      <DiffBody state={state} retry={retry} storageKey={viewedStorageKey(target)} />
    </div>
  );
}
