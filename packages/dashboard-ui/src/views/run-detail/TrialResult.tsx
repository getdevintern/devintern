/**
 * What a trial's run page adds: that nothing was pushed, the diff it would
 * have delivered, and adding the pack it tried.
 */

import { lazy, Suspense, useState } from "react";
import type { ReactNode } from "react";
import { Plus } from "lucide-react";

import { AddPackDialog } from "@/components/AddPackDialog";
import type { PackTarget } from "@/components/AddPackDialog";
import { RenderBoundary } from "@/components/RenderBoundary";
import { Button } from "@/components/ui/button";
import { useAccessGate } from "@/lib/access";
import type {
  RunDetailResponse,
  RunRecord,
  TaskArtifactContent,
  TaskArtifactFile,
} from "@/lib/api";
import { isDemoMode } from "@/lib/demo";
import { parseRunReport } from "@/lib/run-report";
import type { RunReport } from "@/lib/run-report";
import { parseTrialDiff, TRIAL_DIFF_KEY, TRIAL_REPORT_KEY } from "@/lib/trial-diff";
import type { TrialDiff } from "@/lib/trial-diff";
import { useHostRead } from "@/lib/use-host-read";
import { trialViewedStorageKey } from "@/lib/viewed-files";
import { humanizeSchedule } from "@/views/automation-schedule";

/** Loaded on demand: the diff viewer and its highlighter are large. */
const DiffFiles = lazy(() =>
  import("@/components/pr-diff/DiffFiles").then((module) => ({ default: module.DiffFiles })),
);

const NOTICE_ID = "rd-trial";

const artifactOf = (data: RunDetailResponse, key: string): TaskArtifactFile | undefined =>
  (data.artifacts ?? []).filter((file) => file.key === key).at(-1);

/** "Trial run: nothing was pushed", with **Add automation** for a pack that is not installed. */
export function TrialNotice({
  data,
  onChanged,
}: {
  data: RunDetailResponse;
  onChanged: () => void;
}) {
  const admin = useAccessGate("admin");
  const [adding, setAdding] = useState<PackTarget | null>(null);
  const { run, addPack } = data;
  if (!run.trial) return null;
  const running = run.status === "in_progress";
  const schedule = addPack && (humanizeSchedule(addPack.schedule) ?? addPack.schedule);
  return (
    <section
      id={NOTICE_ID}
      tabIndex={-1}
      aria-labelledby="rd-trial-title"
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-lg border border-info-border bg-info-subtle px-4 py-3 outline-none"
    >
      <div className="grid min-w-0 gap-1">
        <h3 id="rd-trial-title" className="text-sm font-semibold">
          {running ? "Trial run: nothing will be pushed" : "Trial run: nothing was pushed"}
        </h3>
        <p className="max-w-[72ch] text-[0.8125rem] [overflow-wrap:anywhere] text-muted-foreground">
          {running
            ? "The report and the diff appear here when the agent is done."
            : addPack
              ? `It is not installed. Add it to run it in ${addPack.repo} on its schedule (${schedule}).`
              : "No pull request was opened, and the automation's schedule did not change."}
        </p>
      </div>
      {addPack && !running && !isDemoMode() ? (
        <Button
          type="button"
          size="sm"
          className="max-sm:h-10"
          disabled={!admin.allowed}
          title={admin.hint}
          onClick={() => setAdding({ ...addPack, tried: true })}
        >
          <Plus aria-hidden="true" />
          Add automation
        </Button>
      ) : null}
      <AddPackDialog
        target={adding}
        returnFocusId={NOTICE_ID}
        onClose={() => {
          setAdding(null);
          onChanged();
        }}
      />
    </section>
  );
}

function StoredReport({
  runId,
  file,
  children,
}: {
  runId: number;
  file: TaskArtifactFile;
  children: (report: RunReport) => ReactNode;
}) {
  const { state } = useHostRead<TaskArtifactContent>(`/api/runs/${runId}/artifacts/${file.id}`);
  const content = state.status === "loaded" ? state.data.content : null;
  const report = content ? parseRunReport(content) : undefined;
  return report ? children(report) : null;
}

/** The report a trial stored although its run ended before recording one, such as a failed trial's. */
export function TrialReport({
  data,
  children,
}: {
  data: RunDetailResponse;
  children: (report: RunReport) => ReactNode;
}) {
  const file = data.run.trial ? artifactOf(data, TRIAL_REPORT_KEY) : undefined;
  if (!file?.available) return null;
  return (
    <StoredReport key={file.id} runId={data.run.id} file={file}>
      {children}
    </StoredReport>
  );
}

function Message({ children }: { children: ReactNode }) {
  return (
    <p className="max-w-[72ch] text-sm [overflow-wrap:anywhere] text-muted-foreground">
      {children}
    </p>
  );
}

/** A trial without changes, said as the result it is. */
function NoChanges({ data }: { data: RunDetailResponse }) {
  const { run, addPack } = data;
  if (run.status !== "succeeded") {
    return <Message>The trial stopped without changing any files.</Message>;
  }
  return (
    <div className="grid gap-1" data-slot="trial-no-changes">
      <p className="text-sm font-medium">This trial found nothing to change.</p>
      {addPack ? (
        <Message>
          You can still add the automation: it looks again each time it runs, and a run with nothing
          to do opens no pull request.
        </Message>
      ) : null}
    </div>
  );
}

function CutNotice({ diff }: { diff: Extract<TrialDiff, { kind: "files" }> }) {
  const missing = diff.totalFiles - diff.files.length;
  if (!diff.cut && missing <= 0) return null;
  return (
    <p role="status" className="prd-notice">
      {[
        diff.cut ? "This diff is too large to show whole." : "",
        missing > 0 ? `${missing} of ${diff.totalFiles} files are not listed.` : "",
      ]
        .filter(Boolean)
        .join(" ")}
    </p>
  );
}

function DiffContent({ data, file }: { data: RunDetailResponse; file: TaskArtifactFile }) {
  const { state, retry } = useHostRead<TaskArtifactContent>(
    `/api/runs/${data.run.id}/artifacts/${file.id}`,
  );
  if (state.status === "loading") {
    return <div role="status" aria-label="Loading diff" className="skeleton h-40 w-full" />;
  }
  if (state.status === "error" || state.data.content === null) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <Message>
          Could not load the diff{state.status === "error" ? `: ${state.error}` : "."}
        </Message>
        <Button type="button" size="sm" variant="outline" onClick={retry}>
          Retry
        </Button>
      </div>
    );
  }
  const diff = parseTrialDiff(state.data.content);
  if (diff.kind === "none") return <NoChanges data={data} />;
  if (diff.kind === "unreadable") return <Message>{diff.reason}</Message>;
  return (
    <RenderBoundary fallback="Could not load the diff viewer. Reload the page to try again.">
      <Suspense fallback={<Message>Loading diff viewer…</Message>}>
        <DiffFiles
          files={diff.files}
          storageKey={trialViewedStorageKey(data.run.id)}
          notice={<CutNotice diff={diff} />}
        />
      </Suspense>
    </RenderBoundary>
  );
}

/** Why a finished trial has no diff to read. */
function missingDiff(run: RunRecord, file: TaskArtifactFile | undefined): string {
  if (file) return "The diff is no longer stored.";
  return run.repo
    ? "The trial ended before a diff was recorded."
    : "This automation works without a repository, so there is no diff.";
}

/** What the trial changed, in the diff view of pull requests. */
export function TrialDiffSection({ data }: { data: RunDetailResponse }) {
  const { run } = data;
  if (!run.trial || run.status === "in_progress") return null;
  const file = artifactOf(data, TRIAL_DIFF_KEY);
  return (
    <section aria-labelledby="rd-trial-diff" className="min-w-0 space-y-3">
      <h3 id="rd-trial-diff" className="section-title">
        Diff
      </h3>
      {file?.available ? (
        <DiffContent key={file.id} data={data} file={file} />
      ) : (
        <Message>{missingDiff(run, file)}</Message>
      )}
    </section>
  );
}
