/**
 * "Suggestions" on the run page: the follow-ups an automation's agent listed
 * in its final report, as cards a person can act on. Delegate (task kind)
 * opens the New task dialog prefilled; Discuss opens the assistant with the
 * suggestion quoted; Dismiss and Reopen set the status. Callers below `act`
 * see the cards without any actions. The inbox rows (`views/InboxSuggestions`)
 * reuse the actions, the access rule and the Delegate dialog from here.
 */

import { useState } from "react";
import { MessageSquare, Send } from "lucide-react";

import { NewTaskDialog } from "@/components/NewTaskDialog";
import { StatusPill } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { useAccessGate } from "@/lib/access";
import { createTask } from "@/lib/api-create-task";
import type { CreatedTask, CreateTaskResult } from "@/lib/api-create-task";
import type { RunRecord } from "@/lib/api";
import { setSuggestionStatus } from "@/lib/api-suggestions";
import type { RunSuggestion, SuggestionKind } from "@/lib/api-suggestions";
import { openAssistant } from "@/lib/assistant-bus";
import { runAskContext } from "@/lib/assistant-context";
import type { SubjectContext } from "@/lib/assistant-context";
import { isDemoMode } from "@/lib/demo";
import { Markdown } from "@/lib/markdown";

export const KIND_LABELS: Record<SuggestionKind, string> = {
  task: "Task",
  config: "Config",
  note: "Note",
};

/** Longest quote of a suggestion put in the composer; the assistant can read the rest itself. */
const MAX_QUOTE_CHARS = 4_000;

/** The suggestion quoted as Markdown, ready for the composer. */
export function suggestionQuote(suggestion: RunSuggestion): string {
  const body =
    suggestion.body.length > MAX_QUOTE_CHARS
      ? `${suggestion.body.slice(0, MAX_QUOTE_CHARS)}…`
      : suggestion.body;
  const quoted = [
    `**${suggestion.title}** (${KIND_LABELS[suggestion.kind].toLowerCase()})`,
    "",
    body,
  ]
    .join("\n")
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
  return `About this suggestion from run #${suggestion.runId}:\n\n${quoted}\n\n`;
}

/** Task suggestions that can be delegated in bulk: open, with a repo. */
export function isBulkDelegable(suggestion: RunSuggestion): boolean {
  return suggestion.kind === "task" && suggestion.status === "open" && Boolean(suggestion.repo);
}

/** Result of delegating several suggestions. */
export interface BulkDelegation {
  /** Task keys, in the order they were enqueued. */
  taskKeys: string[];
  /** Why it stopped early, when it did; later suggestions were left open. */
  error?: string;
}

/**
 * Enqueue each suggestion as a task of the run, one after another. With
 * `chain`, every task waits on the previous one (`after`). Stops at the first
 * failure: what was already enqueued stays delegated.
 */
export async function delegateSuggestions(
  runId: number,
  suggestions: readonly RunSuggestion[],
  options: {
    chain: boolean;
    create?: (input: Parameters<typeof createTask>[0]) => Promise<CreateTaskResult>;
  },
): Promise<BulkDelegation> {
  const create = options.create ?? createTask;
  const taskKeys: string[] = [];
  for (const suggestion of suggestions) {
    const previous = taskKeys.at(-1);
    const result = await create({
      repo: suggestion.repo ?? "",
      title: suggestion.title,
      body: suggestion.body,
      // A retry of the same click returns the existing task instead of a second one.
      idempotencyKey: `dashboard-suggestion-${runId}-${suggestion.id}`,
      parentRunId: runId,
      suggestionId: suggestion.id,
      ...(options.chain && previous ? { after: [previous] } : {}),
    });
    if (!result.ok) {
      return { taskKeys, error: `${suggestion.title}: ${result.error}` };
    }
    taskKeys.push(result.task.taskKey);
  }
  return { taskKeys };
}

function StatusNote({ suggestion }: { suggestion: RunSuggestion }) {
  if (suggestion.status === "delegated") {
    return (
      <StatusPill tone="success">
        Delegated{suggestion.taskKey ? ` · ${suggestion.taskKey}` : ""}
      </StatusPill>
    );
  }
  if (suggestion.status === "dismissed") return <StatusPill tone="neutral">Dismissed</StatusPill>;
  return null;
}

/** What the caller may do with suggestions; nothing in the read-only demo. */
export function useSuggestionAccess(): { canAct: boolean; canAdmin: boolean } {
  const act = useAccessGate("act");
  const admin = useAccessGate("admin");
  const live = !isDemoMode();
  return { canAct: live && act.allowed, canAdmin: live && admin.allowed };
}

/** Delegate, Discuss, Dismiss and Reopen for one suggestion, as its kind and status allow. */
export function SuggestionActions({
  suggestion,
  context,
  canAdmin,
  busy,
  onDelegate,
  onStatus,
  buttonClassName,
}: {
  suggestion: RunSuggestion;
  /** The run a Discuss chat is about. */
  context: SubjectContext;
  canAdmin: boolean;
  busy: boolean;
  onDelegate: () => void;
  onStatus: (action: "dismiss" | "reopen") => void;
  buttonClassName?: string;
}) {
  const discuss = () => {
    const draft = suggestionQuote(suggestion);
    if (suggestion.kind === "config") {
      // Workspace changes go through the workspace assistant (admin), about this run.
      openAssistant({ kind: "workspace", pageContext: context, draft });
    } else {
      openAssistant({ kind: "ask", context, draft });
    }
  };
  const needsAdmin = suggestion.kind === "config" && !canAdmin;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {suggestion.kind === "task" && suggestion.status === "open" ? (
        <Button
          type="button"
          size="sm"
          className={buttonClassName}
          disabled={busy}
          onClick={onDelegate}
        >
          <Send aria-hidden="true" />
          Delegate
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={buttonClassName}
        disabled={needsAdmin}
        title={needsAdmin ? "Changing the workspace needs admin access" : undefined}
        onClick={discuss}
      >
        <MessageSquare aria-hidden="true" />
        Discuss
      </Button>
      {suggestion.status === "open" ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={buttonClassName}
          disabled={busy}
          onClick={() => onStatus("dismiss")}
        >
          Dismiss
        </Button>
      ) : null}
      {suggestion.status === "dismissed" ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={buttonClassName}
          disabled={busy}
          onClick={() => onStatus("reopen")}
        >
          Reopen
        </Button>
      ) : null}
    </div>
  );
}

/** The New task dialog for the suggestion being delegated, linked to it and its run. */
export function DelegateSuggestionDialog({
  suggestion,
  onClose,
  onCreated,
}: {
  /** Null while closed. */
  suggestion: RunSuggestion | null;
  onClose: () => void;
  onCreated: (task: CreatedTask) => void;
}) {
  return (
    <NewTaskDialog
      open={suggestion !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      prefill={
        suggestion
          ? { repo: suggestion.repo, title: suggestion.title, body: suggestion.body }
          : undefined
      }
      lineage={
        suggestion ? { parentRunId: suggestion.runId, suggestionId: suggestion.id } : undefined
      }
      onCreated={onCreated}
    />
  );
}

interface CardProps {
  run: RunRecord;
  suggestion: RunSuggestion;
  canAct: boolean;
  canAdmin: boolean;
  busy: boolean;
  selected: boolean;
  onSelect: (selected: boolean) => void;
  onDelegate: () => void;
  onStatus: (action: "dismiss" | "reopen") => void;
}

function SuggestionCard({
  run,
  suggestion,
  canAct,
  canAdmin,
  busy,
  selected,
  onSelect,
  onDelegate,
  onStatus,
}: CardProps) {
  return (
    <li
      className="space-y-2 rounded-md border border-border px-3 py-2.5"
      data-suggestion-id={suggestion.id}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {canAct && isBulkDelegable(suggestion) ? (
          <input
            type="checkbox"
            checked={selected}
            disabled={busy}
            onChange={(event) => onSelect(event.target.checked)}
            aria-label={`Select "${suggestion.title}"`}
          />
        ) : null}
        <span className="min-w-0 flex-1 basis-48 text-[0.8125rem] font-medium [overflow-wrap:anywhere]">
          {suggestion.title}
        </span>
        <StatusPill tone={suggestion.kind === "task" ? "info" : "neutral"}>
          {KIND_LABELS[suggestion.kind]}
        </StatusPill>
        {suggestion.repo ? (
          <code className="font-mono text-xs text-subtle-foreground">{suggestion.repo}</code>
        ) : null}
        <StatusNote suggestion={suggestion} />
      </div>
      <details className="group">
        <summary className="cursor-pointer text-xs text-muted-foreground">Details</summary>
        <div className="mt-2 max-w-[72ch] text-[0.8125rem]">
          <Markdown>{suggestion.body}</Markdown>
        </div>
      </details>
      {canAct ? (
        <SuggestionActions
          suggestion={suggestion}
          context={runAskContext(run)}
          canAdmin={canAdmin}
          busy={busy}
          onDelegate={onDelegate}
          onStatus={onStatus}
        />
      ) : null}
    </li>
  );
}

/**
 * The run's suggestions. Renders nothing when the run reported none.
 *
 * @param onChanged - Reload the run after an action changed a suggestion or queued a task
 */
export function SuggestionsSection({
  run,
  suggestions,
  onChanged,
}: {
  run: RunRecord;
  suggestions: readonly RunSuggestion[] | undefined;
  onChanged: () => void;
}) {
  const { canAct, canAdmin } = useSuggestionAccess();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [chain, setChain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [delegating, setDelegating] = useState<RunSuggestion | null>(null);
  if (!suggestions || suggestions.length === 0) return null;

  const bulk = suggestions.filter((item) => isBulkDelegable(item) && selected.has(item.id));
  const setStatus = (suggestion: RunSuggestion, action: "dismiss" | "reopen") => {
    setBusy(true);
    setError(null);
    void setSuggestionStatus(run.id, suggestion.id, action)
      .then((result) => {
        if (result.ok) {
          setSelected((current) => new Set([...current].filter((id) => id !== suggestion.id)));
          onChanged();
        } else setError(result.error);
      })
      .finally(() => setBusy(false));
  };
  const delegateSelected = () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    void delegateSuggestions(run.id, bulk, { chain })
      .then((result) => {
        if (result.taskKeys.length > 0) {
          setNotice(
            `Queued ${result.taskKeys.length} task${result.taskKeys.length === 1 ? "" : "s"}${chain ? " in order" : ""}.`,
          );
        }
        if (result.error) setError(result.error);
        setSelected(new Set());
        onChanged();
      })
      .finally(() => setBusy(false));
  };

  return (
    <section
      aria-labelledby="rd-suggestions-heading"
      className="space-y-3 rounded-lg border border-border bg-card px-4 py-4 sm:px-5"
    >
      <h3 id="rd-suggestions-heading" className="section-title">
        Suggestions
      </h3>
      <p className="text-xs text-muted-foreground">
        Follow-ups the agent suggested for a person to decide on.
      </p>
      <ul className="space-y-2" aria-labelledby="rd-suggestions-heading">
        {suggestions.map((suggestion) => (
          <SuggestionCard
            key={suggestion.id}
            run={run}
            suggestion={suggestion}
            canAct={canAct}
            canAdmin={canAdmin}
            busy={busy}
            selected={selected.has(suggestion.id)}
            onSelect={(on) =>
              setSelected((current) => {
                const next = new Set(current);
                if (on) next.add(suggestion.id);
                else next.delete(suggestion.id);
                return next;
              })
            }
            onDelegate={() => setDelegating(suggestion)}
            onStatus={(action) => setStatus(suggestion, action)}
          />
        ))}
      </ul>
      {canAct && suggestions.some(isBulkDelegable) ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button
            type="button"
            size="sm"
            disabled={busy || bulk.length === 0}
            onClick={delegateSelected}
          >
            Delegate selected{bulk.length > 0 ? ` (${bulk.length})` : ""}
          </Button>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={chain}
              disabled={busy}
              onChange={(event) => setChain(event.target.checked)}
            />
            Run one after another
          </label>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-xs text-muted-foreground">
          {notice} They are listed under Follow-ups.
        </p>
      ) : null}
      <DelegateSuggestionDialog
        suggestion={delegating}
        onClose={() => setDelegating(null)}
        onCreated={onChanged}
      />
    </section>
  );
}
