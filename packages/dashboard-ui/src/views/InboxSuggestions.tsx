/**
 * "Suggestions" in the inbox: the open follow-ups of all automation runs. Each
 * row expands in place to the suggestion's text and the run page's actions, so
 * the list can be worked through without opening the runs.
 */

import { useEffect, useRef, useState } from "react";
import { ChevronDown, X } from "lucide-react";

import { NOTIFICATION_POLL_MS } from "@/components/notifications/NotificationBell";
import {
  consumeSuggestionsFocus,
  INBOX_SUGGESTIONS_HEADING_ID as HEADING_ID,
} from "@/components/overview/focus";
import { StatusPill } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { usePoll } from "@/lib/api";
import type { CreatedTask } from "@/lib/api-create-task";
import { OPEN_SUGGESTIONS_URL, setSuggestionStatus } from "@/lib/api-suggestions";
import type { OpenRunSuggestion, OpenSuggestionsResponse } from "@/lib/api-suggestions";
import { Markdown } from "@/lib/markdown";
import { runHash } from "@/lib/routes";
import { cn, formatAge, formatTime } from "@/lib/utils";
import {
  DelegateSuggestionDialog,
  KIND_LABELS,
  SuggestionActions,
  useSuggestionAccess,
} from "@/views/run-detail/Suggestions";

/** Finger-sized on phones, the usual small button from 640px up. */
const TOUCH_BUTTON = "h-10 px-3.5 sm:h-7 sm:px-2.5";

const keyOf = (suggestion: OpenRunSuggestion) => `${suggestion.runId}/${suggestion.id}`;
const toggleId = (key: string) => `inbox-suggestion-${key}-toggle`;

/** Where focus goes once the control that had it is gone. */
interface FocusTarget {
  /** Preferred element, when it is still on the page. */
  opener?: Element | null;
  /** Row to focus; without one, or when it is gone, the section heading. */
  key?: string;
  /** Keep waiting for the row instead of falling back to the heading. */
  wait?: boolean;
}

/** Focus a target after the next render, unless the person has moved on to another control. */
function useFocusAfterRender(): (target: FocusTarget) => void {
  const pending = useRef<FocusTarget | null>(null);
  useEffect(() => {
    const target = pending.current;
    if (!target) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) {
      pending.current = null;
      return;
    }
    const opener =
      target.opener instanceof HTMLElement && target.opener.isConnected ? target.opener : null;
    const row = target.key ? document.getElementById(toggleId(target.key)) : null;
    if (!opener && !row && target.wait) return;
    pending.current = null;
    (opener ?? row ?? document.getElementById(HEADING_ID))?.focus();
  });
  return (target) => {
    pending.current = target;
  };
}

function SuggestionRow({
  suggestion,
  now,
  canAct,
  canAdmin,
  onDelegate,
  onDismissed,
}: {
  suggestion: OpenRunSuggestion;
  now: number;
  canAct: boolean;
  canAdmin: boolean;
  onDelegate: () => void;
  onDismissed: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = keyOf(suggestion);
  const focusAfterRender = useFocusAfterRender();
  const detailsId = `inbox-suggestion-${key}-details`;

  const setStatus = (action: "dismiss" | "reopen") => {
    const opener = document.activeElement;
    setBusy(true);
    setError(null);
    void setSuggestionStatus(suggestion.runId, suggestion.id, action).then((result) => {
      setBusy(false);
      if (result.ok) {
        onDismissed();
        return;
      }
      // Disabling the button while it was busy dropped its focus.
      focusAfterRender({ opener, key });
      setError(result.error);
    });
  };

  return (
    <li data-suggestion-key={key}>
      <button
        type="button"
        id={toggleId(key)}
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((open) => !open)}
        className="flex w-full scroll-mt-20 scroll-mb-36 items-start gap-2 px-4 pt-3 pb-1.5 text-left hover:bg-raised focus-visible:-outline-offset-2!"
      >
        <ChevronDown
          className={cn(
            "mt-0.5 size-4 shrink-0 text-subtle-foreground transition-transform",
            !expanded && "-rotate-90",
          )}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 text-[0.8125rem] font-medium [overflow-wrap:anywhere]">
          {suggestion.title}
        </span>
        <StatusPill tone={suggestion.kind === "task" ? "info" : "neutral"} className="shrink-0">
          {KIND_LABELS[suggestion.kind]}
        </StatusPill>
      </button>
      <div className="grid gap-3 pr-4 pb-3 pl-10">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs [overflow-wrap:anywhere] text-subtle-foreground">
          <a
            href={runHash(suggestion.runId)}
            className="-my-2 py-2 text-primary underline-offset-4 hover:underline"
          >
            Run #{suggestion.runId}
          </a>
          {suggestion.repo ? <span className="font-mono">{suggestion.repo}</span> : null}
          {suggestion.automationId ? <span>{suggestion.automationId}</span> : null}
          <time
            dateTime={new Date(suggestion.startedAt).toISOString()}
            title={formatTime(suggestion.startedAt)}
            className="tabular"
          >
            {formatAge(suggestion.startedAt, now)} ago
          </time>
        </div>
        <div id={detailsId} hidden={!expanded} className="min-w-0 space-y-3">
          {expanded ? (
            <>
              <div className="max-w-[72ch] text-[0.8125rem] [overflow-wrap:anywhere]">
                <Markdown>{suggestion.body}</Markdown>
              </div>
              {canAct ? (
                <SuggestionActions
                  suggestion={suggestion}
                  context={{ kind: "run", runId: suggestion.runId }}
                  canAdmin={canAdmin}
                  busy={busy}
                  onDelegate={onDelegate}
                  onStatus={setStatus}
                  buttonClassName={TOUCH_BUTTON}
                />
              ) : null}
            </>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="text-xs [overflow-wrap:anywhere] text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/** The last action's confirmation. */
interface Notice {
  text: string;
  /** The dismissed suggestion, while it can be reopened from here. */
  undo?: OpenRunSuggestion;
}

/**
 * Sticks near the bottom of the screen, so it is seen from any row and moves
 * none, but above the floating Assistant button, which would cover Undo.
 */
function NoticeBar({
  notice,
  onUndone,
  onClose,
}: {
  notice: Notice;
  onUndone: (suggestion: OpenRunSuggestion) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const focusAfterRender = useFocusAfterRender();
  const { undo } = notice;
  const reopen = (suggestion: OpenRunSuggestion) => {
    const opener = document.activeElement;
    setBusy(true);
    setError(null);
    void setSuggestionStatus(suggestion.runId, suggestion.id, "reopen").then((result) => {
      setBusy(false);
      if (result.ok) {
        onUndone(suggestion);
        return;
      }
      focusAfterRender({ opener });
      setError(result.error);
    });
  };
  return (
    <div
      data-slot="inbox-suggestion-notice"
      className="sticky bottom-20 z-10 flex items-center gap-2 rounded-lg border border-border-strong bg-card py-1.5 pr-1.5 pl-4 text-xs shadow-lg"
    >
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 [overflow-wrap:anywhere]">{notice.text}</p>
        {error ? (
          <p role="alert" className="[overflow-wrap:anywhere] text-danger">
            {error}
          </p>
        ) : null}
      </div>
      {undo ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={TOUCH_BUTTON}
          disabled={busy}
          onClick={() => reopen(undo)}
        >
          Undo
        </Button>
      ) : null}
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className="size-10 sm:size-7"
        aria-label="Close message"
        onClick={onClose}
      >
        <X aria-hidden="true" />
      </Button>
    </div>
  );
}

/** Renders nothing while there are no open suggestions and nothing to confirm. */
export function InboxSuggestions({
  now,
  listReady,
}: {
  now: number;
  /** The notifications above have loaded, so a scroll to this section stays put. */
  listReady: boolean;
}) {
  const { data, refresh } = usePoll<OpenSuggestionsResponse>(
    OPEN_SUGGESTIONS_URL,
    NOTIFICATION_POLL_MS,
  );
  const { canAct, canAdmin } = useSuggestionAccess();
  // Rows handled here since `from` was loaded. The next answer replaces `from`
  // and already lacks them, so a suggestion reopened elsewhere shows up again.
  const [handled, setHandled] = useState<{
    from: OpenSuggestionsResponse | null;
    keys: readonly string[];
  }>({ from: null, keys: [] });
  const [notice, setNotice] = useState<Notice | null>(null);
  const [delegating, setDelegating] = useState<OpenRunSuggestion | null>(null);
  const delegateOpener = useRef<Element | null>(null);
  const focusAfterRender = useFocusAfterRender();

  const handledKeys = handled.from === data ? handled.keys : [];
  const listed = data?.suggestions ?? [];
  const rows = listed.filter((suggestion) => !handledKeys.includes(keyOf(suggestion)));
  const total = (data?.total ?? 0) - (listed.length - rows.length);
  const hidden = total - rows.length;

  // Arriving from the Overview's "View all".
  const shown = listReady && total > 0;
  useEffect(() => {
    if (shown) consumeSuggestionsFocus();
  }, [shown]);

  // Actions finish after later renders; read the list as it is by then.
  const latest = useRef({ data, rows });
  useEffect(() => {
    latest.current = { data, rows };
  });

  /** Take a handled row off the list and confirm it. */
  const leave = (suggestion: OpenRunSuggestion, confirmation: Notice) => {
    const key = keyOf(suggestion);
    const { data: from, rows: current } = latest.current;
    const index = current.findIndex((row) => keyOf(row) === key);
    const next = index === -1 ? undefined : current[index + 1];
    focusAfterRender({ key: next && keyOf(next) });
    setHandled((previous) => ({
      from,
      keys: previous.from === from ? [...previous.keys, key] : [key],
    }));
    setNotice(confirmation);
    refresh();
  };

  const undone = (suggestion: OpenRunSuggestion) => {
    const key = keyOf(suggestion);
    focusAfterRender({ key, wait: true });
    setHandled((previous) => ({
      ...previous,
      keys: previous.keys.filter((item) => item !== key),
    }));
    setNotice((current) =>
      current?.undo === suggestion ? { text: `Reopened “${suggestion.title}”.` } : current,
    );
    refresh();
  };

  return (
    <>
      {/* Always mounted: screen readers skip a live region that appears with its text. */}
      <p role="status" className="sr-only">
        {notice?.text}
      </p>
      {total > 0 || notice ? (
        <section aria-labelledby={HEADING_ID} className="grid min-w-0 gap-2">
          <h3 id={HEADING_ID} tabIndex={-1} className="section-title scroll-mt-20 outline-none">
            Suggestions ({total})
          </h3>
          {rows.length > 0 ? (
            <ul className="divide-y divide-border overflow-clip rounded-lg border border-border bg-card">
              {rows.map((suggestion) => (
                <SuggestionRow
                  key={keyOf(suggestion)}
                  suggestion={suggestion}
                  now={now}
                  canAct={canAct}
                  canAdmin={canAdmin}
                  onDelegate={() => {
                    delegateOpener.current = document.activeElement;
                    setDelegating(suggestion);
                  }}
                  onDismissed={() =>
                    leave(suggestion, {
                      text: `Dismissed “${suggestion.title}”.`,
                      undo: suggestion,
                    })
                  }
                />
              ))}
            </ul>
          ) : null}
          {hidden > 0 ? (
            <p className="text-xs text-subtle-foreground">
              {hidden} more open suggestion{hidden === 1 ? " is" : "s are"} not shown.
            </p>
          ) : null}
          {notice ? (
            <NoticeBar
              key={notice.undo ? keyOf(notice.undo) : notice.text}
              notice={notice}
              onUndone={undone}
              onClose={() => {
                focusAfterRender({});
                setNotice(null);
              }}
            />
          ) : null}
        </section>
      ) : null}
      {/* Outside the section: a poll that empties the list must not close the form. */}
      <DelegateSuggestionDialog
        suggestion={delegating}
        onClose={() => {
          if (!delegating) return;
          const opener = delegateOpener.current;
          focusAfterRender({
            opener: opener === document.body ? null : opener,
            key: keyOf(delegating),
          });
          setDelegating(null);
        }}
        onCreated={(task: CreatedTask) => {
          if (!delegating) return;
          setDelegating(null);
          leave(delegating, { text: `Queued ${task.taskKey} for ${task.repo}.` });
        }}
      />
    </>
  );
}
