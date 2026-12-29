import { useState } from "react";

import { describeEvent, isSupervisorAction } from "@/components/plans/plan-events";
import { SupervisorStatePill } from "@/components/plans/plan-status";
import { Button } from "@/components/ui/button";
import { CodeAndLinks, MarkdownText } from "@/lib/markdown";
import { prName } from "@/lib/plan-waits";
import type { MergeWait } from "@/lib/plan-waits";
import type { PlanView, SupervisorInstruction } from "@/lib/plans";
import { formatPastTime, formatTime } from "@/lib/utils";

/** Sends an instruction; resolves to an error message, or null on success. */
export type InstructHandler = (message: string) => Promise<string | null>;

/** Most recent supervisor actions listed in the panel. */
const RECENT_ACTIONS = 5;

/** Longest instruction the server accepts. */
const MAX_INSTRUCTION_CHARS = 4000;

/** The state in a sentence: what a running turn is on, when a limit ends. */
function stateLine(supervisor: PlanView["supervisor"], waits: MergeWait[]): string {
  switch (supervisor.state) {
    case "running":
      return supervisor.detail ? `Working on ${supervisor.detail}` : "Working on a turn";
    case "waiting_for_answer":
      return "Waiting for your answer to an open question";
    case "paused":
      return "Paused: no retries or turns until resumed";
    case "usage_limited":
      return supervisor.until
        ? `Usage-limited until ${formatTime(supervisor.until)}; it resumes by itself`
        : "Usage-limited; it resumes by itself";
    default: {
      const [first, ...others] = waits;
      if (!first) return "Nothing needs it right now";
      const merged =
        others.length === 0 ? `${prName(first.prUrl)} is merged` : "the open PRs are merged";
      return `Waiting for a merge: the plan continues once ${merged}`;
    }
  }
}

/** The per-task turn cap, shown only when a task is close to it. */
function taskCapLine(supervisor: PlanView["supervisor"]): string | null {
  const busiest = supervisor.busiestTask;
  if (!busiest || busiest.turns < supervisor.maxTurnsPerTask - 1) return null;
  return `${busiest.localId}: ${busiest.turns} of ${supervisor.maxTurnsPerTask} turns for one task`;
}

function InstructionRow({ instruction }: { instruction: SupervisorInstruction }) {
  return (
    <li data-instruction={instruction.id} className="space-y-0.5">
      <p className="text-muted-foreground">
        {instruction.actor}, {formatPastTime(instruction.at)}:
      </p>
      <MarkdownText>{instruction.message}</MarkdownText>
      {instruction.handledAt !== undefined ? (
        <div data-testid="instruction-reply" className="flex gap-1 pl-3 text-foreground">
          <span aria-hidden="true">→</span>
          <MarkdownText>{instruction.reply || "Handled."}</MarkdownText>
        </div>
      ) : (
        <p className="pl-3 text-muted-foreground">→ waiting for the next turn</p>
      )}
    </li>
  );
}

function InstructForm({
  onInstruct,
  disabled,
  hint,
}: {
  onInstruct: InstructHandler;
  disabled: boolean;
  hint?: string;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setError(null);
    const failure = await onInstruct(text.trim());
    if (failure) setError(failure);
    else setText("");
    setBusy(false);
  };
  const blocked = disabled || busy;
  return (
    <form
      className="space-y-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) void send();
      }}
    >
      <textarea
        aria-label="Instruct the supervisor"
        className="min-h-16 w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
        rows={2}
        maxLength={MAX_INSTRUCTION_CHARS}
        value={text}
        disabled={blocked}
        title={hint}
        placeholder="Instruct the supervisor, e.g. “retry api, then tell ui to use the new client”"
        onChange={(event) => setText(event.target.value)}
      />
      <Button type="submit" size="sm" disabled={blocked || !text.trim()} title={hint}>
        Send instruction
      </Button>
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** The plan supervisor as the dashboard shows it: state, usage, recent actions, and a way to steer it. */
export function SupervisorPanel({
  plan,
  waits = [],
  onTogglePause,
  onInstruct,
  disabled,
  hint,
}: {
  plan: PlanView;
  /** Open PRs that keep tasks from starting. */
  waits?: MergeWait[];
  onTogglePause?: () => void;
  onInstruct?: InstructHandler;
  /** No act access, or a request in flight. */
  disabled?: boolean;
  hint?: string;
}) {
  const { supervisor } = plan;
  const actions = plan.events.filter(isSupervisorAction).slice(-RECENT_ACTIONS).reverse();
  const capLine = taskCapLine(supervisor);
  return (
    <section
      aria-label="Supervisor"
      data-testid="supervisor-panel"
      className="space-y-3 rounded-md border border-border bg-card px-4 py-3 text-[0.8125rem]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">Supervisor</h3>
        <span data-testid="supervisor-state" data-state={supervisor.state}>
          <SupervisorStatePill state={supervisor.state} />
        </span>
        {onTogglePause ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-auto"
            disabled={disabled}
            title={hint}
            onClick={onTogglePause}
          >
            {plan.paused ? "Resume supervisor" : "Pause supervisor"}
          </Button>
        ) : null}
      </div>
      <p data-testid="supervisor-state-line">{stateLine(supervisor, waits)}</p>
      <p data-testid="supervisor-usage" className="text-xs text-muted-foreground">
        {supervisor.turns} of {supervisor.maxTurns} turns used
        {supervisor.personTurns > 0
          ? ` · ${supervisor.personTurns} more for your answers and instructions (not counted)`
          : ""}
        {` · ${supervisor.addedTasks} of ${supervisor.maxAddedTasks} tasks added on its own`}
        {capLine ? ` · ${capLine}` : ""}
      </p>
      <p className="text-xs text-muted-foreground">
        The worker&apos;s supervisor runs this plan on its own: it retries, reviews and asks when
        unsure.
      </p>
      {actions.length > 0 ? (
        <ul aria-label="Recent supervisor actions" className="space-y-1 text-xs">
          {actions.map((event) => (
            <li key={event.id} data-supervisor-action={event.kind} className="flex gap-3">
              <time className="w-24 shrink-0 text-muted-foreground">
                {formatPastTime(event.at)}
              </time>
              <span className="min-w-0 break-words">
                <CodeAndLinks>{describeEvent(event)}</CodeAndLinks>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {supervisor.instructions.length > 0 ? (
        <ul aria-label="Instructions" className="space-y-2 text-xs">
          {supervisor.instructions.map((instruction) => (
            <InstructionRow key={instruction.id} instruction={instruction} />
          ))}
        </ul>
      ) : null}
      {onInstruct ? (
        <InstructForm
          onInstruct={onInstruct}
          disabled={Boolean(disabled) || plan.paused}
          hint={plan.paused ? "Resume the supervisor to instruct it" : hint}
        />
      ) : null}
    </section>
  );
}
