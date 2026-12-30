import { useRef, useState } from "react";

import { AskAboutPlan } from "@/components/plans/AskAboutPlan";
import { PrStateLabel } from "@/components/PrStateLabel";
import { EmptyState, StatusPill } from "@/components/shared";
import { DraftActions } from "@/components/plans/DraftActions";
import { MergeWaits } from "@/components/plans/MergeWaits";
import { describeEvent, isSupervisorAction } from "@/components/plans/plan-events";
import { PrLink } from "@/components/plans/PrLink";
import { SupervisorPanel } from "@/components/plans/SupervisorPanel";
import { TaskBrief } from "@/components/plans/TaskBrief";
import { TaskResolution } from "@/components/plans/TaskResolution";
import type { InstructHandler } from "@/components/plans/SupervisorPanel";
import {
  ConformancePill,
  InterfacePill,
  PlanStatusPill,
  PlanTaskStatusPill,
  progressLabel,
} from "@/components/plans/plan-status";
import { QuestionCards } from "@/components/plans/QuestionCards";
import type { AnswerHandler, DismissHandler } from "@/components/plans/QuestionCards";
import { Button } from "@/components/ui/button";
import { useAccessGate } from "@/lib/access";
import { usePoll } from "@/lib/api";
import { isDemoMode } from "@/lib/demo";
import { CodeAndLinks, Markdown, MarkdownText } from "@/lib/markdown";
import { mergeWaits, openPrCount, prName, prNumber, waitingReasonParts } from "@/lib/plan-waits";
import {
  answerQuestion,
  dismissQuestion,
  cancelPlan,
  dependencyOutline,
  enqueuePlan,
  instructSupervisor,
  pausePlan,
  planUrl,
  resumePlan,
} from "@/lib/plans";
import type {
  PlanConformance,
  PlanInterfaceReview,
  PlanQuestion,
  PlanTaskView,
  PlanView,
} from "@/lib/plans";
import { runHash } from "@/lib/routes";
import { formatPastTime } from "@/lib/utils";

/** Live task status changes while workers run, so the page re-reads often. */
const POLL_MS = 3000;

/** The conformance verdict under a task: the verdict, and what is missing or deviates. */
function ConformanceBlock({ conformance }: { conformance: PlanConformance }) {
  const problems = conformance.items.filter((item) => item.status !== "met");
  const met = conformance.items.length - problems.length;
  return (
    <div data-testid="conformance" className="space-y-1 pt-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <ConformancePill verdict={conformance.verdict} />
        <span className="text-muted-foreground">
          {met} of {conformance.items.length} requirements met · reviewed{" "}
          {formatPastTime(conformance.at)}
        </span>
      </div>
      {problems.length > 0 ? (
        <ul className="space-y-0.5">
          {problems.map((item) => (
            <li key={`${item.status}:${item.requirement}`} data-item-status={item.status}>
              <span className="font-medium">{item.status}:</span>{" "}
              <CodeAndLinks>{item.requirement}</CodeAndLinks>
              {item.evidence ? (
                <span className="text-muted-foreground">
                  {" "}
                  (<CodeAndLinks>{item.evidence}</CodeAndLinks>)
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The paired interface reviews under a task, and what disagrees. */
function InterfaceBlock({ review }: { review: PlanInterfaceReview }) {
  return (
    <div data-testid="interface-review" className="space-y-1 pt-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <InterfacePill verdict={review.verdict} />
        <span className="text-muted-foreground">
          with <code>{review.with}</code> · reviewed {formatPastTime(review.at)}
          {review.accepted ? " · accepted as it is" : ""}
        </span>
      </div>
      {review.items.length > 0 ? (
        <ul className="space-y-0.5">
          {review.items.map((item) => (
            <li key={`${item.producer}:${item.detail}`}>
              <span className="font-medium">
                {item.producer} → {item.consumer}:
              </span>{" "}
              <CodeAndLinks>{item.detail}</CodeAndLinks>
              <span className="text-muted-foreground">
                {" "}
                (<CodeAndLinks>{item.evidence}</CodeAndLinks>)
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** A task's PR: its number and recorded state, or a plain link without one. */
function TaskPr({ task }: { task: PlanTaskView }) {
  const { prUrl, prState } = task.result ?? {};
  if (!prUrl) return null;
  if (!prState) return <PrLink url={prUrl}>Pull request</PrLink>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <PrLink url={prUrl}>{prName(prUrl)}</PrLink>
      <PrStateLabel
        pr={{ state: prState, prNumber: prNumber(prUrl) ?? 0 }}
        named={false}
        // Done work that will never land must not read as a success.
        tone={task.status === "done" && prState === "closed" ? "danger" : undefined}
      />
    </span>
  );
}

function WaitingReason({ task, tasks }: { task: PlanTaskView; tasks: PlanTaskView[] }) {
  if (!task.waitingReason) return null;
  return (
    <span data-testid="waiting-reason" className="min-w-0 break-words">
      {waitingReasonParts(task, tasks).map((part, index) =>
        part.prUrl ? (
          // oxlint-disable-next-line react/no-array-index-key -- parts of one string, never reordered
          <PrLink key={index} url={part.prUrl}>
            {part.text}
          </PrLink>
        ) : (
          part.text
        ),
      )}
    </span>
  );
}

function TaskRow({
  task,
  tasks,
  depth,
  questions,
}: {
  task: PlanTaskView;
  /** Every task of the plan, to name the ones this task waits for. */
  tasks: PlanTaskView[];
  depth: number;
  /** The plan's questions that name this task. */
  questions: PlanQuestion[];
}) {
  return (
    <li
      className="space-y-1 rounded-md border border-border bg-card px-3 py-2.5 text-[0.8125rem]"
      style={{ marginLeft: `${depth * 1.25}rem` }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <PlanTaskStatusPill status={task.status} />
        {task.blockedBy ? (
          <span data-testid="blocked-pill">
            <StatusPill tone="danger">blocked by {task.blockedBy.join(", ")}</StatusPill>
          </span>
        ) : null}
        <span className="font-medium">{task.title}</span>
        <code className="text-xs text-muted-foreground">{task.localId}</code>
        <span className="text-xs text-muted-foreground">{task.repo}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {task.dependsOn.length > 0 ? (
          <span>
            after {task.dependsOn.join(", ")}
            {task.dependencyMode ? ` (${task.dependencyMode})` : ""}
          </span>
        ) : null}
        <WaitingReason task={task} tasks={tasks} />
        {task.result?.runId !== undefined ? (
          <a className="text-primary" href={runHash(task.result.runId)}>
            Run #{task.result.runId}
          </a>
        ) : null}
        <TaskPr task={task} />
        {task.result?.error ? <span className="text-danger">{task.result.error}</span> : null}
      </div>
      {task.conformance ? <ConformanceBlock conformance={task.conformance} /> : null}
      {task.interfaces?.map((review) => (
        <InterfaceBlock key={review.with} review={review} />
      ))}
      <TaskResolution questions={questions} decisions={task.decisions ?? []} />
      {task.brief ? <TaskBrief title={task.title} brief={task.brief} /> : null}
    </li>
  );
}

/** The plan page body: goal, contract, tasks, and the event timeline. */
export function PlanDetail({
  plan,
  onEnqueue,
  enqueuing,
  enqueueError,
  onCancel,
  onTogglePause,
  onAnswer,
  onDismiss,
  onInstruct,
  cancelNotice,
  cancelDisabled,
  cancelHint,
}: {
  plan: PlanView;
  /** Enqueue the plan; offered on a draft. */
  onEnqueue?: () => void;
  enqueuing?: boolean;
  enqueueError?: string | null;
  onCancel?: () => void;
  /** Pause the supervisor, or resume it when the plan is paused. */
  onTogglePause?: () => void;
  onAnswer?: AnswerHandler;
  onDismiss?: DismissHandler;
  /** Send an instruction to the supervisor. */
  onInstruct?: InstructHandler;
  cancelNotice?: string | null;
  cancelDisabled?: boolean;
  cancelHint?: string;
}) {
  const draft = plan.status === "draft";
  const waits = mergeWaits(plan.tasks);
  const openPrs = plan.status === "completed" ? 0 : openPrCount(plan.tasks);
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold">{plan.title}</h2>
        <PlanStatusPill status={plan.status} />
        <span className="text-sm tabular-nums text-muted-foreground">
          {progressLabel(plan.progress)}
          {openPrs > 0 ? `, ${openPrs} ${openPrs === 1 ? "PR" : "PRs"} open` : ""}
        </span>
        {plan.paused ? <StatusPill tone="warning">paused</StatusPill> : null}
        <div className="ml-auto flex items-center gap-2">
          <AskAboutPlan planId={plan.id} title={plan.title} />
          {plan.status === "active" && onCancel ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={cancelDisabled}
              title={cancelHint}
              onClick={onCancel}
            >
              Cancel plan
            </Button>
          ) : null}
        </div>
      </header>
      {draft ? (
        <DraftActions
          taskCount={plan.tasks.length}
          warnings={plan.warnings}
          onEnqueue={onEnqueue}
          onCancel={onCancel}
          enqueuing={enqueuing}
          disabled={cancelDisabled}
          hint={cancelHint}
          error={enqueueError}
        />
      ) : null}
      <MergeWaits waits={waits} />
      {plan.status === "active" ? (
        <SupervisorPanel
          plan={plan}
          waits={waits}
          onTogglePause={onTogglePause}
          onInstruct={onInstruct}
          disabled={cancelDisabled}
          hint={cancelHint}
        />
      ) : null}
      <QuestionCards
        questions={plan.questions}
        onAnswer={onAnswer}
        onDismiss={onDismiss}
        disabled={cancelDisabled}
        hint={cancelHint}
      />
      {cancelNotice ? (
        <p role="status" className="text-xs text-muted-foreground">
          {cancelNotice}
        </p>
      ) : null}
      {plan.report ? (
        <section aria-label="Final report" data-testid="final-report" className="space-y-2">
          <h3 className="text-xs font-semibold uppercase text-muted-foreground">Final report</h3>
          <div className="rounded-md border border-border bg-card px-4 py-3">
            <Markdown>{plan.report.markdown}</Markdown>
          </div>
        </section>
      ) : null}
      <section aria-label="Goal">
        <h3 className="mb-1 text-xs font-semibold uppercase text-muted-foreground">Goal</h3>
        <MarkdownText className="max-w-[72ch] text-sm">{plan.goal}</MarkdownText>
      </section>
      <details className="rounded-md border border-border bg-card px-3 py-2">
        <summary className="cursor-pointer text-sm font-medium">Shared contract</summary>
        <MarkdownText className="mt-2 text-[0.8125rem] leading-relaxed">
          {plan.contract}
        </MarkdownText>
      </details>
      {!draft && plan.warnings.length > 0 ? (
        <ul aria-label="Warnings" className="space-y-1 text-xs text-warning">
          {plan.warnings.map((warning) => (
            <li key={warning}>
              <CodeAndLinks>{warning}</CodeAndLinks>
            </li>
          ))}
        </ul>
      ) : null}
      <section aria-label="Tasks" className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">Tasks</h3>
        <ul className="space-y-2">
          {dependencyOutline(plan.tasks).map(({ task, depth }) => (
            <TaskRow
              key={task.localId}
              task={task}
              tasks={plan.tasks}
              depth={depth}
              questions={plan.questions.filter((question) => question.localId === task.localId)}
            />
          ))}
        </ul>
      </section>
      <section aria-label="Timeline" className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">Timeline</h3>
        <ol className="space-y-1 text-xs">
          {plan.events.map((event) => (
            <li
              key={event.id}
              data-supervisor={isSupervisorAction(event) ? "true" : undefined}
              className={`flex gap-3 ${isSupervisorAction(event) ? "text-foreground" : "text-muted-foreground"}`}
            >
              <time
                className="w-28 shrink-0 text-muted-foreground"
                dateTime={new Date(event.at).toISOString()}
              >
                {formatPastTime(event.at)}
              </time>
              <span className="min-w-0 break-words">
                <CodeAndLinks>{describeEvent(event)}</CodeAndLinks>
              </span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

/** The enqueue request of this page; a successful one stays `pending`. */
type EnqueueState = { kind: "idle" } | { kind: "pending" } | { kind: "failed"; error: string };

function LivePlan({ planId }: { planId: string }) {
  const { data, error, loading, refresh } = usePoll<PlanView>(planUrl(planId), POLL_MS);
  const gate = useAccessGate("act");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [enqueue, setEnqueue] = useState<EnqueueState>({ kind: "idle" });
  const enqueueSent = useRef(false);
  if (error && !data) return <EmptyState title="Could not load the plan" body={error} />;
  if (loading && !data) return <p className="text-sm text-muted-foreground">Loading plan…</p>;
  if (!data) return null;
  const submitEnqueue = async () => {
    // Two presses can arrive before the disabled button renders.
    if (enqueueSent.current) return;
    enqueueSent.current = true;
    setNotice(null);
    setEnqueue({ kind: "pending" });
    const result = await enqueuePlan(planId);
    if (result.ok) {
      // Stays pending: the draft is shown until the refresh lands.
      setNotice(result.message);
    } else {
      setEnqueue({ kind: "failed", error: result.error });
      enqueueSent.current = false;
    }
    refresh();
  };
  const cancel = async () => {
    setBusy(true);
    setEnqueue({ kind: "idle" });
    const result = await cancelPlan(planId);
    setNotice(result.ok ? result.message : `Could not cancel: ${result.error}`);
    setBusy(false);
    refresh();
  };
  const togglePause = async () => {
    setBusy(true);
    const result = await (data.paused ? resumePlan(planId) : pausePlan(planId));
    setNotice(
      result.ok
        ? data.paused
          ? "Supervisor resumed"
          : "Supervisor paused"
        : `Could not ${data.paused ? "resume" : "pause"}: ${result.error}`,
    );
    setBusy(false);
    refresh();
  };
  const answer: AnswerHandler = async (questionId, text) => {
    const result = await answerQuestion(planId, questionId, text);
    refresh();
    return result.ok ? null : result.error;
  };
  const dismiss: DismissHandler = async (questionId) => {
    const result = await dismissQuestion(planId, questionId);
    refresh();
    return result.ok ? null : result.error;
  };
  const instruct: InstructHandler = async (message) => {
    const result = await instructSupervisor(planId, message);
    refresh();
    return result.ok ? null : result.error;
  };
  return (
    <PlanDetail
      plan={data}
      onEnqueue={() => void submitEnqueue()}
      enqueuing={enqueue.kind === "pending"}
      enqueueError={enqueue.kind === "failed" ? enqueue.error : null}
      onCancel={() => void cancel()}
      onTogglePause={() => void togglePause()}
      onAnswer={answer}
      onDismiss={dismiss}
      onInstruct={instruct}
      cancelNotice={notice}
      cancelDisabled={busy || !gate.allowed}
      cancelHint={gate.hint}
    />
  );
}

export function PlanDetailView({ planId }: { planId: string }) {
  if (isDemoMode()) {
    return (
      <EmptyState
        title="The orchestrator is not part of the demo"
        body="Try DevIntern on your repo."
      />
    );
  }
  return <LivePlan key={planId} planId={planId} />;
}
