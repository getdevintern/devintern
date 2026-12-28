import { useRef } from "react";
import type { Ref } from "react";

import { DiffFiles } from "@/components/pr-diff/DiffFiles";
import type { DiffFilesHandle } from "@/components/pr-diff/DiffFiles";
import { HostLink } from "@/components/pr-diff/HostLink";
import { PrDiscussion } from "@/components/pr-diff/PrDiscussion";
import { PrSummaryHeader } from "@/components/pr-diff/PrSummaryHeader";
import { EmptyState } from "@/components/shared";
import { Button } from "@/components/ui/button";
import type { AgentPrSummary, PrDiffResponse } from "@/lib/agent-prs";
import { prDiffQuery } from "@/lib/routes";
import type { PrDiffTarget } from "@/lib/routes";
import { useHostRead } from "@/lib/use-host-read";
import type { HostReadState } from "@/lib/use-host-read";
import { viewedStorageKey } from "@/lib/viewed-files";

// oxlint-disable-next-line import/no-unassigned-import -- view styles
import "./pr-diff.css";

type AvailableDiff = Extract<PrDiffResponse, { available: true }>;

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
  filesRef,
  headerLinks,
}: {
  state: HostReadState<PrDiffResponse>;
  retry: () => void;
  storageKey: string;
  filesRef: Ref<DiffFilesHandle>;
  /** The page heading already links to the code host. */
  headerLinks: boolean;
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
      ref={filesRef}
      files={diff.files}
      storageKey={storageKey}
      link={headerLinks ? null : <HostLink href={diff.prUrl} />}
      notice={<TruncationNotice diff={diff} />}
    />
  );
}

/** One agent PR's diff, read in place. Read-only: reviewing happens on the host. */
export default function PrDiffView({ target }: { target: PrDiffTarget }) {
  const query = prDiffQuery(target);
  const { state, retry } = useHostRead<PrDiffResponse>(`/api/agent-prs/diff?${query}`);
  // Local state, read on its own: it shows at once, and when the host cannot be read.
  const summary = useHostRead<AgentPrSummary>(`/api/agent-prs/summary?${query}`).state;
  const files = useRef<DiffFilesHandle>(null);
  const paths =
    state.status === "loaded" && state.data.available
      ? state.data.files.map((file) => file.path)
      : [];
  return (
    <div className="prd-view">
      <PrSummaryHeader
        target={target}
        summary={summary.status === "loaded" ? summary.data : undefined}
        paths={paths}
        onOpenPath={(path) => files.current?.reveal(path)}
      />
      <PrDiscussion url={`/api/agent-prs/discussion?${query}`} />
      <DiffBody
        state={state}
        retry={retry}
        storageKey={viewedStorageKey(target)}
        filesRef={files}
        headerLinks={summary.status === "loaded"}
      />
    </div>
  );
}
