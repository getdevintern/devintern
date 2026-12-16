import { PatchDiff } from "@pierre/diffs/react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { RenderBoundary } from "@/components/RenderBoundary";
import { Checkbox } from "@/components/ui/checkbox";
import type { PrDiffFile } from "@/lib/agent-prs";
import { omissionText } from "@/lib/pr-diff";

export type DiffStyle = "unified" | "split";

/** Sits the viewer on the dashboard's card surface instead of the theme's own. */
const SURFACE_CSS = ":host { --diffs-dark-bg: var(--card); --diffs-light-bg: var(--card); }";

/** The dashboard's color scheme, as declared on the root element. */
function dashboardThemeType(): "light" | "dark" {
  const scheme = window.getComputedStyle(document.documentElement).colorScheme ?? "";
  return scheme.includes("light") && !scheme.includes("dark") ? "light" : "dark";
}

/** `+12 −3`, or a dash for counts the code host does not give. */
export function LineCounts({
  additions,
  deletions,
}: {
  additions: number | null;
  deletions: number | null;
}) {
  return (
    <span className="prd-counts">
      <span className="text-success" aria-label={`${additions ?? "unknown"} additions`}>
        +{additions ?? "–"}
      </span>
      <span className="text-danger" aria-label={`${deletions ?? "unknown"} deletions`}>
        −{deletions ?? "–"}
      </span>
    </span>
  );
}

/** One collapsible file with its "Viewed" mark; its diff is only rendered while open. */
export function DiffFileSection({
  id,
  file,
  open,
  diffStyle,
  onToggle,
  viewed,
  onViewedChange,
}: {
  id: string;
  file: PrDiffFile;
  open: boolean;
  diffStyle: DiffStyle;
  onToggle: () => void;
  viewed: boolean;
  onViewedChange: (viewed: boolean) => void;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section id={id} className="prd-file" aria-label={file.path}>
      <div className="prd-file-bar" data-open={open}>
        <button type="button" className="prd-file-head" aria-expanded={open} onClick={onToggle}>
          <Chevron className="size-4 shrink-0" aria-hidden="true" />
          <span className="prd-path">
            {file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ` : ""}
            {file.path}
          </span>
          <span className="subtle-text">{file.status}</span>
          <LineCounts additions={file.additions} deletions={file.deletions} />
        </button>
        <label className="prd-viewed">
          <Checkbox checked={viewed} onCheckedChange={(state) => onViewedChange(state === true)} />
          Viewed
        </label>
      </div>
      {open ? (
        file.patch === undefined ? (
          <p className="muted-text px-3 py-2 text-sm">{omissionText(file.omitted)}</p>
        ) : (
          <RenderBoundary key={file.patch} fallback="Could not render this file's diff.">
            <PatchDiff
              patch={file.patch}
              options={{
                diffStyle,
                disableFileHeader: true,
                preferredHighlighter: "highlights",
                theme: { dark: "pierre-dark", light: "pierre-light" },
                themeType: dashboardThemeType(),
                tokenizeMaxLineLength: 1000,
                unsafeCSS: SURFACE_CSS,
              }}
            />
          </RenderBoundary>
        )
      ) : null}
    </section>
  );
}
