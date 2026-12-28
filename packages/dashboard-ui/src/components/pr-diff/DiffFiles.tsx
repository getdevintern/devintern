import { useImperativeHandle, useState, useSyncExternalStore } from "react";
import type { ReactNode, Ref } from "react";

import { DiffFileSection, LineCounts } from "@/components/pr-diff/DiffFileSection";
import type { DiffStyle } from "@/components/pr-diff/DiffFileSection";
import { PageVirtualizer } from "@/components/pr-diff/PageVirtualizer";
import { FilterGroup } from "@/components/shared";
import type { PrDiffFile } from "@/lib/agent-prs";
import { diffTotals, initiallyOpenFiles, omissionText } from "@/lib/pr-diff";
import { readViewedMarks, storeViewedMark, viewedPaths } from "@/lib/viewed-files";

// oxlint-disable-next-line import/no-unassigned-import -- view styles
import "@/views/pr-diff.css";

const DIFF_STYLES: readonly DiffStyle[] = ["unified", "split"];
const NARROW_QUERY = "(max-width: 899px)";

function subscribeNarrow(onChange: () => void): () => void {
  const media = window.matchMedia(NARROW_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

const isNarrow = (): boolean => window.matchMedia(NARROW_QUERY).matches;

/** What the rest of the page can ask of the file list. */
export interface DiffFilesHandle {
  /** Open the file with this path and scroll to it. */
  reveal: (path: string) => void;
}

/** A file index, then one collapsible section per file. */
export function DiffFiles({
  files,
  storageKey,
  link,
  notice,
  ref,
}: {
  files: readonly PrDiffFile[];
  /** Where this browser keeps the "Viewed" marks. */
  storageKey: string;
  /** Link to the same diff elsewhere. */
  link?: ReactNode;
  /** What is missing from `files`. */
  notice?: ReactNode;
  ref?: Ref<DiffFilesHandle>;
}) {
  const [viewed, setViewed] = useState(() =>
    viewedPaths(files, readViewedMarks(storageKey, files)),
  );
  const [open, setOpen] = useState(() => initiallyOpenFiles(files, viewed));
  const [preferred, setPreferred] = useState<DiffStyle>("unified");
  const narrow = useSyncExternalStore(subscribeNarrow, isNarrow, () => false);
  const totals = diffTotals(files);

  const toggle = (path: string): void =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  const setFileViewed = (file: PrDiffFile, checked: boolean): void => {
    storeViewedMark(storageKey, file, checked);
    const update = (current: Set<string>, add: boolean): Set<string> => {
      const next = new Set(current);
      if (add) next.add(file.path);
      else next.delete(file.path);
      return next;
    };
    setViewed((current) => update(current, checked));
    setOpen((current) => update(current, !checked));
  };
  const reveal = (path: string, id: string): void => {
    setOpen((current) => new Set(current).add(path));
    document.getElementById(id)?.scrollIntoView({ block: "start" });
  };
  useImperativeHandle(
    ref,
    () => ({
      reveal: (path) => {
        const index = files.findIndex((file) => file.path === path);
        if (index !== -1) reveal(path, `prd-file-${index}`);
      },
    }),
    [files],
  );

  return (
    <>
      <div className="toolbar">
        <p className="muted-text flex items-center gap-2 text-sm">
          {files.length} changed file{files.length === 1 ? "" : "s"}
          <LineCounts additions={totals.additions} deletions={totals.deletions} />
        </p>
        <p className="muted-text text-sm" aria-live="polite">
          {viewed.size} of {files.length} file{files.length === 1 ? "" : "s"} viewed
        </p>
        {link}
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
      {notice}
      <ul className="prd-list" aria-label="Changed files">
        {files.map((file, index) => (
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
      <PageVirtualizer>
        {files.map((file, index) => (
          <DiffFileSection
            key={file.path}
            id={`prd-file-${index}`}
            file={file}
            open={open.has(file.path)}
            diffStyle={narrow ? "unified" : preferred}
            onToggle={() => toggle(file.path)}
            viewed={viewed.has(file.path)}
            onViewedChange={(checked) => setFileViewed(file, checked)}
          />
        ))}
      </PageVirtualizer>
    </>
  );
}
