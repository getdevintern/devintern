import { useId, useState } from "react";

import { StatusBadge } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { NewerAttempt, RetryAuditEntry, RetryResultRun } from "@/lib/api";
import { MAX_TASK_MESSAGE_CHARS } from "@/lib/api-tasks";
import { runHash } from "@/lib/routes";
import { cn, formatTime } from "@/lib/utils";
import { supersedesRetry } from "./NewerAttempt";

/** First line of a result run's outcome reason, shown for runs that did not succeed. */
export function resultReasonLine(result: RetryResultRun): string | undefined {
  if (result.status === "succeeded" || !result.outcomeReason) {
    return undefined;
  }
  const line = result.outcomeReason.split("\n", 1)[0]?.trim();
  return line || undefined;
}

/** Link to the run a retry produced, with its status and (when not succeeded) why. */
export function RetryResultLink({ result }: { result: RetryResultRun }) {
  const reason = resultReasonLine(result);
  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1">
      <a href={runHash(result.id)} className="ref-link font-medium" title="Open the resulting run">
        Run #{result.id}
      </a>
      <StatusBadge status={result.status} />
      {reason ? (
        <span className="min-w-0 break-words text-xs text-muted-foreground">{reason}</span>
      ) : null}
    </span>
  );
}

/**
 * The run produced by the retry that added the newest audit entry, once it has
 * started. `baselineAuditId` is the newest entry id before the click (-1 when
 * there was none); until the refreshed trail has a newer entry, nothing links.
 */
export function newRetryResult(
  audit: RetryAuditEntry[],
  baselineAuditId: number | undefined,
): RetryResultRun | undefined {
  const latest = audit[0];
  if (baselineAuditId === undefined || !latest || latest.id === baselineAuditId) {
    return undefined;
  }
  return latest.resultRun;
}

/**
 * Outcome banner after a retry attempt (success and failure are terminal).
 * Once the refreshed audit trail resolves the run the retry produced, a
 * successful banner links to it instead of pointing at the run list.
 */
export function RetryFeedback({
  kind,
  message,
  resultRun,
}: {
  kind: "success" | "error";
  message: string;
  resultRun?: RetryResultRun;
}) {
  return (
    <div
      role="status"
      className={cn(
        "rounded-md border px-3 py-2 text-sm",
        kind === "success"
          ? "border-success-border bg-success-subtle text-success"
          : "border-danger-border bg-danger-subtle text-danger",
      )}
    >
      {kind === "success" && resultRun ? (
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>Retry started</span>
          <RetryResultLink result={resultRun} />
        </span>
      ) : (
        message
      )}
    </div>
  );
}

/** Optional reply to the agent, sent with the re-queue of an ad-hoc task. */
function ReplyField({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="mt-3 max-w-[72ch] space-y-1.5">
      <label htmlFor={id} className="block text-[0.8125rem] font-medium">
        Reply to the agent (optional)
      </label>
      <Textarea
        id={id}
        className="bg-background"
        value={value}
        maxLength={MAX_TASK_MESSAGE_CHARS}
        disabled={disabled}
        aria-describedby={`${id}-hint`}
        onChange={(event) => onChange(event.target.value)}
      />
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        Answer why the run stopped. The agent follows it on the next run; configured checks still
        apply.
      </p>
    </div>
  );
}

/** Inline confirmation strip shown between the first click and the POST. */
export function RetryConfirm({
  taskKey,
  kind = "task",
  trial = false,
  newerAttempt,
  busy,
  onCancel,
  onConfirm,
}: {
  taskKey?: string;
  kind?: "task" | "automation" | "injected";
  /** The run is a trial, and so is its retry. */
  trial?: boolean;
  /** Newest later run at the same work; named when it succeeded or is in progress. */
  newerAttempt?: NewerAttempt;
  busy: boolean;
  onCancel: () => void;
  /** `message` is the reply typed for an ad-hoc task, when any. */
  onConfirm: (message?: string) => void;
}) {
  const [reply, setReply] = useState("");
  const automation = kind === "automation";
  const injected = kind === "injected";
  return (
    <div className="rounded-md border border-border bg-muted px-3 py-2.5">
      {newerAttempt && supersedesRetry(newerAttempt) ? (
        <p className="mb-1.5 max-w-[72ch] text-[0.8125rem] text-foreground">
          This work was already retried:{" "}
          <a href={runHash(newerAttempt.id)} className="ref-link font-medium">
            Run #{newerAttempt.id}
          </a>{" "}
          {newerAttempt.status === "in_progress" ? "is in progress" : "succeeded"}
          {newerAttempt.prNumber !== undefined ? ` (PR #${newerAttempt.prNumber})` : ""}. Retrying
          can duplicate that work.
        </p>
      ) : null}
      <p className="max-w-[72ch] text-[0.8125rem] text-muted-foreground">
        {trial ? (
          <>Try it once more? Like this run, it uses your subscription and opens no pull request.</>
        ) : automation ? (
          <>Start a new run of this automation? The current run stays in history.</>
        ) : injected ? (
          <>
            Re-queue {taskKey ? <code className="font-mono">{taskKey}</code> : "this ad-hoc task"}?
            The worker resumes the branch and report the interrupted run left behind, when it
            recorded them. The current run stays in history.
          </>
        ) : (
          <>
            Schedule a new run of{" "}
            {taskKey ? <code className="font-mono">{taskKey}</code> : "this task"}? This bypasses
            the retry limit. The current run stays in history.
          </>
        )}
      </p>
      {injected ? <ReplyField value={reply} disabled={busy} onChange={setReply} /> : null}
      <div className="mt-2.5 flex gap-2">
        <Button
          size="sm"
          variant="destructive"
          onClick={() => onConfirm(reply.trim() || undefined)}
          disabled={busy}
        >
          {busy
            ? automation
              ? "Triggering…"
              : injected
                ? "Re-queuing…"
                : "Scheduling…"
            : automation
              ? "Start new run"
              : injected
                ? "Re-queue task"
                : "Schedule retry"}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Audited retry history: who re-ran this run's task, when, and how. */
export function RetryAuditList({ entries }: { entries: RetryAuditEntry[] }) {
  if (entries.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="rd-retry-history">
      <h3 id="rd-retry-history" className="section-title mb-2">
        Retry history
      </h3>
      <ul className="space-y-2">
        {entries.map((entry) => (
          <li key={entry.id} className="text-[0.8125rem]">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className={entry.action === "failed" ? "text-danger" : "text-success"}>
                {entry.action}
              </span>
              <span>by {entry.actor}</span>
              <span className="tabular text-xs text-subtle-foreground">
                {formatTime(entry.createdAt)}
                {entry.pid !== undefined ? ` · pid ${entry.pid}` : ""}
              </span>
            </div>
            {entry.message ? (
              <p className="mt-0.5 text-xs text-muted-foreground">{entry.message}</p>
            ) : null}
            {entry.action === "failed" ? null : (
              <div className="mt-1 text-xs" data-retry-result="">
                {entry.resultRun ? (
                  <RetryResultLink result={entry.resultRun} />
                ) : (
                  <span className="text-subtle-foreground">no run recorded yet</span>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
