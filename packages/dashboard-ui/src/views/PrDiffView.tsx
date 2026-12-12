import { ExternalLink } from "lucide-react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { DiffFileSection, LineCounts } from "@/components/pr-diff/DiffFileSection";
import type { DiffStyle } from "@/components/pr-diff/DiffFileSection";
import { EmptyState, FilterGroup } from "@/components/shared";
import { Button } from "@/components/ui/button";
import type { PrDiffResponse } from "@/lib/agent-prs";
import { diffTotals, initiallyOpenFiles, omissionText } from "@/lib/pr-diff";
import { prDiffQuery } from "@/lib/routes";
import type { PrDiffTarget } from "@/lib/routes";

// oxlint-disable-next-line import/no-unassigned-import -- view styles
import "./pr-diff.css";

type AvailableDiff = Extract<PrDiffResponse, { available: true }>;

type LoadState =
  | { status: "loading" }
  | { status: "error"; error: string; prUrl?: string }
  | { status: "loaded"; diff: PrDiffResponse };

const DIFF_STYLES: readonly DiffStyle[] = ["unified", "split"];
const NARROW_QUERY = "(max-width: 899px)";

/** Fetched once per visit (and on retry): a diff is not worth polling. */
function usePrDiff(url: string): { state: LoadState; retry: () => void } {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    fetch(url, { signal: controller.signal })
      .then(async (response) => {
        const body: unknown = await response.json().catch(() => null);
        if (response.ok && body) {
          return { status: "loaded", diff: body as PrDiffResponse } as const;
        }
        const failure = body as { error?: string; prUrl?: string } | null;
        return {
          status: "error",
          error: failure?.error ?? `HTTP ${response.status}`,
          prUrl: failure?.prUrl,
        } as const;
      })
      .catch((cause: unknown) => ({
        status: "error" as const,
        error: cause instanceof Error ? cause.message : String(cause),
      }))
      .then((next) => {
        if (!controller.signal.aborted) setState(next);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [url, attempt]);
  return { state, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}

function subscribeNarrow(onChange: () => void): () => void {
  const media = window.matchMedia(NARROW_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

const isNarrow = (): boolean => window.matchMedia(NARROW_QUERY).matches;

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

function DiffFiles({ diff }: { diff: AvailableDiff }) {
  const [open, setOpen] = useState(() => initiallyOpenFiles(diff.files));
  const [preferred, setPreferred] = useState<DiffStyle>("unified");
  const narrow = useSyncExternalStore(subscribeNarrow, isNarrow, () => false);
  const totals = diffTotals(diff.files);

  const toggle = (path: string): void =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  const reveal = (path: string, id: string): void => {
    setOpen((current) => new Set(current).add(path));
    document.getElementById(id)?.scrollIntoView({ block: "start" });
  };

  return (
    <>
      <div className="toolbar">
        <p className="muted-text flex items-center gap-2 text-sm">
          {diff.files.length} changed file{diff.files.length === 1 ? "" : "s"}
          <LineCounts additions={totals.additions} deletions={totals.deletions} />
        </p>
        <HostLink href={diff.prUrl} />
        {narrow ? null : (
          <FilterGroup
            className="toolbar-spacer"
            options={DIFF_STYLES}
            value={preferred}
            onChange={setPreferred}
            formatLabel={(style) => (style === "unified" ? "Unified" : "Split")}
          />
        )}
      </div>
      <TruncationNotice diff={diff} />
      <ul className="prd-list" aria-label="Changed files">
        {diff.files.map((file, index) => (
          <li key={file.path}>
            <button type="button" onClick={() => reveal(file.path, `prd-file-${index}`)}>
              <span className="prd-path">{file.path}</span>
              {file.patch === undefined ? (
                <span className="subtle-text" title={omissionText(file.omitted)}>
                  not shown
                </span>
              ) : null}
              <LineCounts additions={file.additions} deletions={file.deletions} />
            </button>
          </li>
        ))}
      </ul>
      {diff.files.map((file, index) => (
        <DiffFileSection
          key={file.path}
          id={`prd-file-${index}`}
          file={file}
          open={open.has(file.path)}
          diffStyle={narrow ? "unified" : preferred}
          onToggle={() => toggle(file.path)}
        />
      ))}
    </>
  );
}

function DiffBody({ state, retry }: { state: LoadState; retry: () => void }) {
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
  const { diff } = state;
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
  return <DiffFiles diff={diff} />;
}

/** One agent PR's diff, read in place. Read-only: reviewing happens on the host. */
export default function PrDiffView({ target }: { target: PrDiffTarget }) {
  const { state, retry } = usePrDiff(`/api/agent-prs/diff?${prDiffQuery(target)}`);
  return (
    <div className="prd-view">
      <h2 className="section-title mb-3">
        <span className="subtle-text">{target.repo}</span> #{target.number}
      </h2>
      <DiffBody state={state} retry={retry} />
    </div>
  );
}
