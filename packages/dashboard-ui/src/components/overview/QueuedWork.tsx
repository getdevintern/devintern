/**
 * Overview's "Queued" disclosure: work the worker has accepted but not
 * started (ad-hoc tasks, dashboard retries, webhook deliveries, automations
 * waiting for a free slot, and PR jobs waiting for a slot or for their PR). Closed by
 * default so active work keeps the panel; each row opens in place to show
 * what will run, for which repo, and why it may be held back. A pending
 * ad-hoc task can be cancelled from its row until it starts, including while
 * the worker has claimed it and is holding it; the row then says why.
 */

import { useAccessGate } from "@/lib/access";
import { ArrowRight, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { DependencyList } from "@/components/overview/DependencyLinks";
import { consumeQueuedFocus, queuedItemDomId } from "@/components/overview/focus";
import { formatIn } from "@/components/overview/overview-model";
import { TaskDescription } from "@/components/TaskDescription";
import { TaskMessages } from "@/components/TaskMessages";
import { TicketKey } from "@/components/TicketKey";
import { Button } from "@/components/ui/button";
import { cancelTask, notifyQueueChanged } from "@/lib/api";
import { fetchTaskDetails, resumeTask } from "@/lib/api-tasks";
import type { CancelledTaskItem, QueuedWorkItem, QueuedWorkKind } from "@/lib/api";
import { isDemoMode } from "@/lib/demo";
import { automationHash, runHash } from "@/lib/routes";
import { formatPastTime, formatTime } from "@/lib/utils";

const KIND_LABELS: Record<QueuedWorkKind, string> = {
  "ad-hoc": "Ad-hoc task",
  retry: "Retry",
  webhook: "PR event",
  automation: "Automation",
  "pr-job": "PR job",
  tracker: "Tracker ticket",
  "usage-limit": "Tracker ticket",
};

function usageLimitWaitText(wait: NonNullable<QueuedWorkItem["usageLimitWait"]>): string {
  return `Waiting for ${wait.harness} usage limit to reset at ${formatTime(wait.until)}`;
}

/** Short reason of an item the worker's supervisor is holding back. */
function waitingText(waitingOn: NonNullable<QueuedWorkItem["waitingOn"]>): string {
  if (waitingOn === "daily-cap") return "Daily cap reached";
  if (waitingOn === "open-pr-limit") return "Waiting for review";
  if (waitingOn === "exclusive") return "Waiting for this PR";
  if (waitingOn === "memory") return "Waiting for free memory";
  if (waitingOn === "disk") return "Waiting for free disk space";
  return "Waiting for a slot";
}

/** Label of the fact showing the row's message. */
function messageLabel(item: QueuedWorkItem): string {
  const waits = item.waitingOn || item.kind === "automation" || item.kind === "pr-job";
  return waits ? "Waiting" : "Last note";
}

function blockReasonLabel(waitingOn: QueuedWorkItem["waitingOn"]): string {
  if (waitingOn === "daily-cap") return "Daily cap";
  if (waitingOn === "open-pr-limit") return "Open pull requests";
  return waitingOn === "disk" ? "Disk" : "Memory";
}

/** A tracker item without a tracker name is a held task of unknown origin. */
function kindLabel(item: QueuedWorkItem): string {
  return item.kind === "tracker" && !item.tracker ? "Task" : KIND_LABELS[item.kind];
}

/** Whether the item is backing off and cannot be picked up yet. */
function heldUntil(item: QueuedWorkItem, now: number): number | undefined {
  return item.notBefore !== undefined && item.notBefore > now ? item.notBefore : undefined;
}

/** One-line reason under the kind label: backoff, failed attempts, or who queued it. */
function statusDetail(item: QueuedWorkItem, now: number): string | undefined {
  if (item.cancelling) return "Cancelling";
  if (item.usageLimitWait) return usageLimitWaitText(item.usageLimitWait);
  if (item.waitingOn) return waitingText(item.waitingOn);
  if (item.dependencyState) {
    const label = item.dependencyState === "blocked" ? "Blocked" : "Waiting";
    return item.dependencyReason ? `${label}: ${item.dependencyReason}` : label;
  }
  const held = heldUntil(item, now);
  if (held !== undefined) {
    const times = item.deferCount ? ` · deferred ${item.deferCount}×` : "";
    return `Backing off${times}`;
  }
  if (item.attempts)
    return `${item.attempts} failed ${item.attempts === 1 ? "attempt" : "attempts"}`;
  if (item.kind === "automation" || item.kind === "pr-job") return "Waiting for a slot";
  if (item.actor) return `Queued by ${item.actor}`;
  return undefined;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** Confirmation shown before an unstarted ad-hoc task is withdrawn. */
export function cancelConfirmText(item: Pick<QueuedWorkItem, "taskKey" | "title">): string {
  return `"${item.title}" (${item.taskKey}) will not run, and no branch or PR is created.`;
}

/**
 * Cancel action for one ad-hoc row that has not started, pending or held.
 */
function CancelTaskControl({
  item,
  onCancelled,
}: {
  item: QueuedWorkItem;
  onCancelled: (id: string) => void;
}) {
  const act = useAccessGate("act");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const taskKey = item.taskKey;
  // A running row already has a cancellation in flight; a second request
  // would only be refused as "already started".
  if (!taskKey || item.cancelling || isDemoMode()) return null;
  const cancel = async () => {
    setConfirming(false);
    setBusy(true);
    setNotice(null);
    const result = await cancelTask(taskKey);
    setBusy(false);
    if (result.ok) {
      onCancelled(item.id);
    } else {
      setNotice(result.error);
    }
    // Either outcome changed what the queue shows; refresh every count now.
    notifyQueueChanged();
  };
  if (confirming) {
    return (
      <div className="aq-confirm" role="group" aria-labelledby={`aq-confirm-${item.id}`}>
        <p id={`aq-confirm-${item.id}`} className="aq-confirm-title">
          Cancel this task?
        </p>
        <p className="aq-confirm-text">{cancelConfirmText(item)}</p>
        <div className="aq-actions">
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-confirm-cancel=""
            onClick={() => void cancel()}
          >
            Cancel task
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(false)}>
            Keep task
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="aq-actions">
      <Button
        type="button"
        variant="destructive"
        size="sm"
        aria-busy={busy || undefined}
        disabled={busy || !act.allowed}
        title={act.hint}
        onClick={() => setConfirming(true)}
      >
        {busy ? "Cancelling…" : "Cancel task"}
      </Button>
      {notice ? (
        <p className="text-xs text-danger" role="alert">
          {notice}
        </p>
      ) : null}
    </div>
  );
}

/** Ad-hoc edit and cancellation-progress facts, kept out of the already-complex row body. */
function EditFacts({ item }: { item: QueuedWorkItem }) {
  if (!item.editCount && !item.cancelling) return null;
  return (
    <>
      {item.editCount ? (
        <Fact label="Edits">
          edited {item.editCount} time{item.editCount === 1 ? "" : "s"}
        </Fact>
      ) : null}
      {item.cancelling ? (
        <Fact label="Cancelling">
          <span className="text-warning">stopping the running child…</span>
        </Fact>
      ) : null}
    </>
  );
}

function DeferralFacts({ item }: { item: QueuedWorkItem }) {
  return (
    <>
      {item.usageLimitWait ? (
        <Fact label="Waiting">{usageLimitWaitText(item.usageLimitWait)}</Fact>
      ) : null}
      {item.deferCount ? <Fact label="Deferrals">{item.deferCount}</Fact> : null}
    </>
  );
}

function QueuedDetails({
  item,
  now,
  onCancelled,
}: {
  item: QueuedWorkItem;
  now: number;
  onCancelled: (id: string) => void;
}) {
  const held = heldUntil(item, now);
  return (
    <div className="aq-body">
      <dl className="aq-facts">
        <Fact label="Source">{kindLabel(item)}</Fact>
        {item.taskKey ? <Fact label="Task">{item.taskKey}</Fact> : null}
        {item.repo ? <Fact label="Repository">{item.repo}</Fact> : null}
        {item.eventType ? <Fact label="Event">{item.eventType}</Fact> : null}
        {item.prNumber !== undefined ? (
          <Fact label="Pull request">
            <TicketKey label={`#${item.prNumber}`} href={item.prUrl} />
          </Fact>
        ) : null}
        {item.actor ? (
          <Fact label={item.kind === "automation" ? "Started by" : "Queued by"}>{item.actor}</Fact>
        ) : null}
        <Fact label="Queued">{formatTime(item.createdAt)}</Fact>
        {held !== undefined ? (
          <Fact label="Eligible">
            {formatTime(held)} ({formatIn(held, now)})
          </Fact>
        ) : null}
        {item.dependencyLinks?.length ? (
          <Fact label={`Depends on (${item.dependencyMode ?? "merged"})`}>
            <DependencyList
              links={item.dependencyLinks}
              stackedOn={item.stackedOn}
              repo={item.repo}
              crossRepoAware={item.kind === "ad-hoc"}
            />
          </Fact>
        ) : item.dependsOn?.length ? (
          <Fact label="Depends on">
            {item.dependsOn.join(", ")} ({item.dependencyMode ?? "merged"})
          </Fact>
        ) : null}
        {item.dependencyState && item.dependencyReason ? (
          <Fact label={item.dependencyState === "blocked" ? "Blocked" : "Waiting"}>
            {item.dependencyState === "blocked" ? (
              <span className="text-danger">{item.dependencyReason}</span>
            ) : (
              item.dependencyReason
            )}
          </Fact>
        ) : null}
        <DeferralFacts item={item} />
        <EditFacts item={item} />
        {item.attempts ? <Fact label="Attempts">{item.attempts}</Fact> : null}
        {item.message ? <Fact label={messageLabel(item)}>{item.message}</Fact> : null}
        {item.blockReason ? (
          <Fact label={blockReasonLabel(item.waitingOn)}>{item.blockReason}</Fact>
        ) : null}
        {item.lastError ? (
          <Fact label="Last error">
            <span className="text-danger">{item.lastError}</span>
          </Fact>
        ) : null}
      </dl>
      {item.runId !== undefined ? (
        <a className="aq-link" href={runHash(item.runId)}>
          Open the run being retried
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </a>
      ) : null}
      {item.automationId !== undefined ? (
        <a className="aq-link" href={automationHash(item.automationId)}>
          Open the automation
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </a>
      ) : null}
      {item.kind === "ad-hoc" ? (
        <>
          <div className="aq-prompt">
            <TaskDescription description={item.body} title={item.title} />
            {item.bodyTruncated ? (
              <p className="mt-2 text-xs text-subtle-foreground">Prompt shortened for display.</p>
            ) : null}
          </div>
          <CancelTaskControl item={item} onCancelled={onCancelled} />
        </>
      ) : null}
    </div>
  );
}

function QueuedRow({
  item,
  now,
  onCancelled,
}: {
  item: QueuedWorkItem;
  now: number;
  onCancelled: (id: string) => void;
}) {
  const held = heldUntil(item, now);
  const detail = statusDetail(item, now);
  const repo = item.repo?.split("/").pop();
  return (
    <li className="aq-item" id={queuedItemDomId(item.id)} tabIndex={-1}>
      <details>
        <summary className="aw-row" data-kind="queued">
          <div className="aw-main">
            <span className="aq-title" title={item.title}>
              <ChevronRight className="size-3.5" aria-hidden="true" />
              {item.title}
            </span>
            <div className="aw-meta">
              {item.taskKey && item.taskKey !== item.title ? <span>{item.taskKey}</span> : null}
              {repo ? <span title={item.repo}>{repo}</span> : null}
            </div>
          </div>
          <div className="aw-status">
            <span className="aw-phase text-muted-foreground">
              <span className="aw-phase-label">
                <span className="status-dot" aria-hidden="true" />
                {kindLabel(item)}
              </span>
            </span>
            {detail ? (
              <span className="aw-detail" title={detail}>
                {detail}
              </span>
            ) : null}
          </div>
          {held !== undefined ? (
            <time
              className="aw-time"
              dateTime={new Date(held).toISOString()}
              title={`Eligible ${formatTime(held)}`}
            >
              {formatIn(held, now)}
            </time>
          ) : (
            <time
              className="aw-time"
              dateTime={new Date(item.createdAt).toISOString()}
              title={`Queued ${formatTime(item.createdAt)}`}
            >
              {formatPastTime(item.createdAt, now)}
            </time>
          )}
        </summary>
        <QueuedDetails item={item} now={now} onCancelled={onCancelled} />
      </details>
    </li>
  );
}

const CANCEL_SOURCE_LABELS: Record<NonNullable<CancelledTaskItem["cancelledBy"]>, string> = {
  cli: "the CLI",
  dashboard: "the dashboard",
};

/** Where a task was cancelled from and when, e.g. `Cancelled from the dashboard 5m ago`. */
function cancelledLine(item: CancelledTaskItem, now: number): string {
  const by = item.cancelledBy ? ` from ${CANCEL_SOURCE_LABELS[item.cancelledBy]}` : "";
  const when = item.cancelledAt !== undefined ? ` ${formatPastTime(item.cancelledAt, now)}` : "";
  return `Cancelled${by}${when}`;
}

/** One cancelled row with an on-demand detail view and a resume action. */
function CancelledRow({ item, now }: { item: CancelledTaskItem; now: number }) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<Awaited<ReturnType<typeof fetchTaskDetails>>>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  const toggle = async () => {
    if (!open) setDetails(await fetchTaskDetails(item.taskKey));
    setOpen(!open);
  };
  const resume = async () => {
    setBusy(true);
    const result = await resumeTask(item.taskKey);
    setBusy(false);
    if (result.ok) {
      notifyQueueChanged();
      setNotice("Re-queued; the worker resumes this branch on its next poll.");
    } else {
      setNotice(result.error ?? "The task could not be re-queued.");
    }
  };
  return (
    <li className="aq-cancelled-row">
      <span className="aq-title" title={item.title}>
        {item.title}
      </span>
      <span
        className="text-subtle-foreground"
        title={item.cancelledAt !== undefined ? formatTime(item.cancelledAt) : undefined}
      >
        {item.taskKey} · {item.repo.split("/").pop()} · {cancelledLine(item, now)}
        {item.editCount ? ` · edited ${item.editCount} time${item.editCount === 1 ? "" : "s"}` : ""}
        {item.cancelReason ? ` · ${item.cancelReason}` : ""}
      </span>
      <span className="flex items-center gap-2">
        <button type="button" className="aq-link" onClick={() => void toggle()}>
          {open ? "Hide details" : "Details"}
        </button>
        {details?.resumable ? (
          <button
            type="button"
            className="aq-link"
            onClick={() => void resume()}
            disabled={busy}
            title={details.resumableReason}
          >
            {busy ? "Resuming…" : "Resume"}
          </button>
        ) : null}
      </span>
      {open ? (
        <span className="aq-body col-span-full text-xs">
          {details ? (
            <>
              <span className={details.resumable ? "text-warning" : "text-subtle-foreground"}>
                Resumable: {details.resumable ? "yes" : "no"} ({details.resumableReason})
              </span>
              {details.parentRunId !== undefined ? (
                <a className="aq-link" href={runHash(details.parentRunId)}>
                  From run #{details.parentRunId}
                </a>
              ) : null}
              <TaskMessages messages={details.messages} />
              <TaskDescription description={details.body} title={details.title} />
            </>
          ) : (
            "Loading details…"
          )}
          {notice ? <p className="text-warning">{notice}</p> : null}
        </span>
      ) : null}
    </li>
  );
}

/** Recently cancelled ad-hoc tasks: the audit trail of what will not run. */
function CancelledList({ items, now }: { items: CancelledTaskItem[]; now: number }) {
  if (items.length === 0) return null;
  return (
    <div className="aq-cancelled">
      <p className="aq-cancelled-title">Recently cancelled</p>
      <ul aria-label="Recently cancelled tasks">
        {items.map((item) => (
          <CancelledRow key={item.id} item={item} now={now} />
        ))}
      </ul>
    </div>
  );
}

/**
 * A closed disclosure of pending work; renders nothing when nothing is queued
 * and nothing was cancelled recently.
 */
export function QueuedWork({
  items,
  total,
  cancelled = [],
  now,
}: {
  items: QueuedWorkItem[];
  /** Every pending item, including any beyond `items`. */
  total: number;
  /** Recently cancelled ad-hoc tasks, newest first. */
  cancelled?: CancelledTaskItem[];
  now: number;
}) {
  // Rows cancelled here disappear at once, before the next poll confirms it.
  const [withdrawn, setWithdrawn] = useState<ReadonlySet<string>>(() => new Set());
  const visible = items.filter((item) => !withdrawn.has(item.id));
  const shownTotal = Math.max(visible.length, total - (items.length - visible.length));
  const onCancelled = (id: string) => setWithdrawn((current) => new Set(current).add(id));
  // A dependency link elsewhere may have asked to reveal one of these rows.
  useEffect(() => {
    consumeQueuedFocus();
  }, [items]);
  if (visible.length === 0 && cancelled.length === 0 && withdrawn.size === 0) return null;
  const hidden = Math.max(0, shownTotal - visible.length);
  const next = visible[0];
  return (
    <details className="aw-finished aw-queued">
      <summary>
        <ChevronRight className="size-4" aria-hidden="true" />
        Queued <span className="aw-count">{shownTotal}</span>
        {next ? (
          <span className="aq-next" title={next.title}>
            next: {next.title}
          </span>
        ) : null}
      </summary>
      {visible.length === 0 ? <p className="aq-more">Nothing queued.</p> : null}
      <ul className="aw-list" aria-label="Queued work">
        {visible.map((item) => (
          <QueuedRow key={item.id} item={item} now={now} onCancelled={onCancelled} />
        ))}
        {hidden > 0 ? (
          <li className="aq-more">
            {hidden} more queued {hidden === 1 ? "item" : "items"} not shown
          </li>
        ) : null}
      </ul>
      <CancelledList items={cancelled} now={now} />
    </details>
  );
}
