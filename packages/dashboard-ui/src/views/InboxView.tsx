import { useEffect, useRef, useState } from "react";
import { BellOff, CheckCheck, Inbox } from "lucide-react";

import { NOTIFICATION_POLL_MS } from "@/components/notifications/NotificationBell";
import { NotificationItem } from "@/components/notifications/NotificationItem";
import { useNow } from "@/components/overview/use-now";
import { EmptyState } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAccessGate } from "@/lib/access";
import { usePoll } from "@/lib/api";
import {
  INBOX_TAB_LABELS,
  INBOX_TABS,
  dailyRowSeriesLabel,
  inboxQuery,
  markAllNotificationsRead,
  muteNotificationGroup,
  mutedSeriesLabel,
  NOTIFICATION_MUTES_URL,
  NOTIFICATIONS_CHANGED_EVENT,
  notificationsUrl,
  unmuteNotificationGroup,
} from "@/lib/api-notifications";
import type {
  InboxTab,
  NotificationListResponse,
  NotificationMutesResponse,
  NotificationRecord,
} from "@/lib/api-notifications";
import { isDemoMode } from "@/lib/demo";
import { centerHorizontally } from "@/lib/scroll";
import { formatTime } from "@/lib/utils";
import { InboxAdvisorRow, useAdvisorWarnings } from "@/views/InboxAdvisor";
import { InboxSuggestions } from "@/views/InboxSuggestions";

const PAGE_SIZE = 50;
/** The API caps one page at 200 rows. */
const MAX_LIMIT = 200;

const EMPTY_COPY: Record<InboxTab, { title: string; body: string; resolvedBody: string }> = {
  needs_you: {
    title: "Nothing needs you",
    body: "DevIntern problems, escalations, exhausted retries, broken automations, and unhealthy sources show up here until they are resolved.",
    resolvedBody:
      "No DevIntern problems, escalations, exhausted retries, broken automations, or unhealthy sources yet.",
  },
  problems: {
    title: "No DevIntern problems",
    body: "When a DevIntern step itself fails (verification, git, PR creation), it shows up here, grouped by error, until a later run of the task succeeds.",
    resolvedBody: "DevIntern has not recorded a failure of its own pipeline yet.",
  },
  review: {
    title: "Nothing waiting on review",
    body: "Runs a review or merge rule handed back to a human, and runs the agent could not finish, show up here.",
    resolvedBody: "No escalations yet.",
  },
  activity: {
    title: "No recent activity",
    body: "PRs DevIntern opens or auto-merges and work it delegates show up here.",
    resolvedBody: "PRs DevIntern opens or auto-merges and work it delegates show up here.",
  },
  all: {
    title: "Inbox is empty",
    body: "Nothing is open right now. Turn on “Show resolved” to see earlier notifications.",
    resolvedBody: "DevIntern has not recorded any notifications yet.",
  },
};

/**
 * Tab strip that scrolls sideways on phones: edge fades appear on the side that
 * has more tabs, and the active tab is kept in view.
 */
function InboxTabList({ tab }: { tab: InboxTab }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const start = el.scrollLeft > 2;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  };
  useEffect(() => {
    const el = ref.current;
    const active = el?.querySelector<HTMLElement>('[data-state="active"]');
    if (el && active) centerHorizontally(el, active);
    measure();
  }, [tab]);
  useEffect(() => {
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  return (
    <TabsList
      ref={ref}
      aria-label="Notification filter"
      className="inbox-tab-list"
      data-fade-start={edges.start || undefined}
      data-fade-end={edges.end || undefined}
      onScroll={measure}
    >
      {INBOX_TABS.map((option) => (
        <TabsTrigger key={option} value={option} data-tab={option}>
          {INBOX_TAB_LABELS[option]}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

/** What muting this row hides, which depends on how its group is keyed. */
function muteExplanation(target: NotificationRecord): string {
  const series = dailyRowSeriesLabel(target.groupKey);
  if (series) {
    return `This mutes ${series} on every day. Rows from other days and later days are hidden from the bell, the inbox, and the overview, and are not sent to your notification channels.`;
  }
  if (target.kind === "work_spawned") {
    return `This hides only “${target.title}”. It belongs to one run, so notifications from other runs still show.`;
  }
  return `Future notifications from the same cause as “${target.title}” will be hidden from the bell, the inbox, and the overview. Notifications already in this group are hidden too.`;
}

/** Confirm before muting: say what will be hidden from now on. */
function MuteDialog({
  target,
  onClose,
}: {
  target: NotificationRecord | null;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    const result = await muteNotificationGroup(target.groupKey);
    setBusy(false);
    if (result.ok) onClose();
    else setError(result.error);
  };
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) {
          setError(null);
          onClose();
        }
      }}
    >
      <DialogContent data-slot="mute-dialog">
        <DialogHeader>
          <DialogTitle>Mute this group?</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {target ? muteExplanation(target) : null} You can unmute it later under “Muted groups”
            at the bottom of the inbox.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            size="sm"
            data-confirm-mute
            onClick={() => void confirm()}
            aria-busy={busy || undefined}
          >
            <BellOff aria-hidden="true" />
            Mute group
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Muted groups (a daily series in words, else the key) with an Unmute action, collapsed by default. */
function MutedGroups({ actionsEnabled }: { actionsEnabled: boolean }) {
  const { data } = usePoll<NotificationMutesResponse>(NOTIFICATION_MUTES_URL, 30_000, {
    refreshOn: NOTIFICATIONS_CHANGED_EVENT,
  });
  const [error, setError] = useState<string | null>(null);
  const act = useAccessGate("act");
  const mutes = data?.mutes ?? [];
  if (mutes.length === 0) return null;
  return (
    <details className="rounded-lg border border-border bg-card px-4 py-3 text-xs">
      <summary className="cursor-pointer font-medium text-muted-foreground">
        Muted groups ({mutes.length})
      </summary>
      <ul className="mt-3 grid gap-2" aria-label="Muted groups">
        {mutes.map((mute) => {
          const series = mutedSeriesLabel(mute.groupKey);
          return (
            <li key={mute.groupKey} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {series ? (
                <span className="wrap-anywhere text-foreground">{series}</span>
              ) : (
                <code className="font-mono break-all text-foreground">{mute.groupKey}</code>
              )}
              <span className="text-subtle-foreground">muted {formatTime(mute.mutedAt)}</span>
              {actionsEnabled ? (
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label={`Unmute ${series ?? mute.groupKey}`}
                  disabled={!act.allowed}
                  title={act.hint}
                  onClick={() =>
                    void unmuteNotificationGroup(mute.groupKey).then((result) =>
                      setError(result.ok ? null : result.error),
                    )
                  }
                >
                  Unmute
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {error ? (
        <p role="alert" className="mt-2 text-danger">
          {error}
        </p>
      ) : null}
    </details>
  );
}

/** The notification inbox: tabs by severity, resolved toggle, row actions. */
export function InboxView() {
  const [tab, setTab] = useState<InboxTab>("needs_you");
  const [showResolved, setShowResolved] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [muteTarget, setMuteTarget] = useState<NotificationRecord | null>(null);
  const [markAllBusy, setMarkAllBusy] = useState(false);
  const [markAllError, setMarkAllError] = useState<string | null>(null);
  const actionsEnabled = !isDemoMode();
  const now = useNow(15_000);
  const { data, error } = usePoll<NotificationListResponse>(
    notificationsUrl(inboxQuery(tab, showResolved, limit)),
    NOTIFICATION_POLL_MS,
    { refreshOn: NOTIFICATIONS_CHANGED_EVENT },
  );

  const markAll = async () => {
    setMarkAllBusy(true);
    setMarkAllError(null);
    const result = await markAllNotificationsRead();
    setMarkAllBusy(false);
    if (!result.ok) setMarkAllError(result.error);
  };

  const rows = data?.notifications ?? [];
  const advisorWarnings = useAdvisorWarnings();
  const showAdvisor = (tab === "needs_you" || tab === "all") && advisorWarnings.length > 0;
  const empty = EMPTY_COPY[tab];
  return (
    <div className="inbox-view grid min-w-0 gap-4">
      <div className="inbox-controls flex flex-wrap items-center justify-between gap-3">
        <Tabs
          className="inbox-tabs"
          value={tab}
          onValueChange={(next) => {
            setTab(next as InboxTab);
            setLimit(PAGE_SIZE);
          }}
        >
          <InboxTabList tab={tab} />
        </Tabs>
        <div className="inbox-filters flex flex-wrap items-center gap-4">
          <div className="inbox-resolved flex items-center gap-2">
            <Checkbox
              id="inbox-show-resolved"
              checked={showResolved}
              onCheckedChange={(checked) => {
                setShowResolved(checked === true);
                setLimit(PAGE_SIZE);
              }}
            />
            <Label htmlFor="inbox-show-resolved" className="text-xs font-normal">
              Show resolved
            </Label>
          </div>
          {actionsEnabled ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void markAll()}
              aria-busy={markAllBusy || undefined}
              data-mark-all-read
            >
              <CheckCheck aria-hidden="true" />
              Mark all read
            </Button>
          ) : null}
        </div>
      </div>
      {markAllError ? (
        <p role="alert" className="text-xs text-danger">
          {markAllError}
        </p>
      ) : null}

      {showAdvisor ? <InboxAdvisorRow findings={advisorWarnings} now={now} /> : null}

      {!data ? (
        error ? (
          <EmptyState title="Could not load notifications" body={error} />
        ) : (
          <div
            className="skeleton h-40 w-full"
            aria-busy="true"
            aria-label="Loading notifications"
          />
        )
      ) : rows.length === 0 ? (
        // "Nothing needs you" would contradict the advisor row above it.
        showAdvisor ? null : (
          <EmptyState
            icon={Inbox}
            title={empty.title}
            body={showResolved ? empty.resolvedBody : empty.body}
          />
        )
      ) : (
        <section aria-label={INBOX_TAB_LABELS[tab]} className="grid gap-2">
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {rows.map((notification) => (
              <NotificationItem
                key={notification.id}
                notification={notification}
                now={now}
                actionsEnabled={actionsEnabled}
                onMute={setMuteTarget}
              />
            ))}
          </ul>
          {data.total > rows.length ? (
            <div className="flex items-center justify-between gap-3 text-xs text-subtle-foreground">
              <span>
                Showing {rows.length} of {data.total}
              </span>
              {limit < MAX_LIMIT ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setLimit((current) => Math.min(MAX_LIMIT, current + PAGE_SIZE))}
                >
                  Show more
                </Button>
              ) : null}
            </div>
          ) : null}
        </section>
      )}

      {tab === "needs_you" || tab === "all" ? (
        <InboxSuggestions now={now} listReady={data !== null || error !== null} />
      ) : null}

      <MutedGroups actionsEnabled={actionsEnabled} />
      <MuteDialog target={muteTarget} onClose={() => setMuteTarget(null)} />
    </div>
  );
}
