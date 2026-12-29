import { useId } from "react";

import { Button } from "@/components/ui/button";
import { CodeAndLinks } from "@/lib/markdown";

/** What a person decides on a draft: its warnings, then Enqueue plan and Cancel plan. */
export function DraftActions({
  taskCount,
  warnings,
  onEnqueue,
  onCancel,
  enqueuing,
  disabled,
  hint,
  error,
}: {
  taskCount: number;
  warnings: string[];
  onEnqueue?: () => void;
  onCancel?: () => void;
  /** The enqueue request runs, or it succeeded and the page still shows the draft. */
  enqueuing?: boolean;
  disabled?: boolean;
  /** Why the buttons are disabled for this caller. */
  hint?: string;
  /** Why the last enqueue failed. */
  error?: string | null;
}) {
  const effectId = useId();
  return (
    <section
      aria-label="Approve this draft"
      className="space-y-3 rounded-md border border-border-strong bg-card px-4 py-3"
    >
      {warnings.length > 0 ? (
        <ul
          aria-label="Warnings"
          className="space-y-1 rounded-md border border-warning-border bg-warning-subtle px-3 py-2 text-xs text-warning"
        >
          {warnings.map((warning) => (
            <li key={warning} className="break-words">
              <CodeAndLinks>{warning}</CodeAndLinks>
            </li>
          ))}
        </ul>
      ) : null}
      <p id={effectId} className="text-[0.8125rem] text-muted-foreground">
        {taskCount === 1
          ? "Queues 1 task. The worker can start it right away."
          : `Queues ${taskCount} tasks. The worker can start the first ones right away.`}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {onEnqueue ? (
          <Button
            type="button"
            size="sm"
            disabled={disabled || enqueuing}
            title={hint}
            aria-busy={enqueuing}
            aria-describedby={effectId}
            onClick={onEnqueue}
          >
            {enqueuing ? "Enqueuing…" : "Enqueue plan"}
          </Button>
        ) : null}
        {onCancel ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || enqueuing}
            title={hint}
            onClick={onCancel}
          >
            Cancel plan
          </Button>
        ) : null}
        {error ? (
          <p role="alert" className="min-w-0 text-xs break-words text-danger">
            Could not enqueue: {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}
