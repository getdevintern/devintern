/**
 * Cards for the assistant's proposals. The agent never changes anything
 * itself: it proposes, and a person acts here. Each card calls the
 * proposals endpoint, shows the result inline, and cannot be acted on again
 * once the server has answered (a failed request can be retried).
 */

import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { FileDiff, FilePen, GitPullRequest, ListPlus, Play } from "lucide-react";

import { Response } from "@/components/ai/response";
import { DiffBlock } from "@/components/ai/code-block";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccessGate } from "@/lib/access";
import type { AccessLevel } from "@/lib/access";
import { applyProposal, discardProposal } from "@/lib/assistant-api";
import type { CommentProposalEdits, ProposalOutcome, TaskProposalEdits } from "@/lib/assistant-api";
import type {
  AutomationPromptProposal,
  ConfigChangeProposal,
  PrFeedbackProposal,
  Proposal,
  RunAutomationProposal,
  TaskProposal,
} from "@/lib/assistant-proposals";
import { automationHash, runHash } from "@/lib/routes";
import { useFeedbackRun } from "@/lib/use-feedback-run";
import { cn } from "@/lib/utils";

import { enqueuedTaskKey, isSettled, useProposalStore } from "./proposal-store";

type Action = "apply" | "discard";

/** Apply/discard for one proposal, guarded so it reaches the server once. */
function useProposalAction(proposal: Proposal) {
  const store = useProposalStore();
  const [local, setLocal] = useState<ProposalOutcome | undefined>(undefined);
  const [pending, setPending] = useState<Action | null>(null);
  const busy = useRef(false);
  const outcome = store.outcomes[proposal.proposalId] ?? local;
  const settled = isSettled(outcome);

  const act = async (action: Action, edits?: TaskProposalEdits | CommentProposalEdits) => {
    if (busy.current || settled) return;
    busy.current = true;
    setPending(action);
    const result =
      action === "apply"
        ? await applyProposal(proposal.proposalId, edits)
        : await discardProposal(proposal.proposalId);
    setLocal(result);
    store.record(proposal.proposalId, result);
    if (action === "apply") store.onApplied(proposal, result);
    setPending(null);
    // A failed request leaves the card usable; any server answer ends it.
    busy.current = isSettled(result);
  };
  return { outcome, pending, settled, act };
}

const CONFLICT_TEXT = "The file changed since the assistant read it, ask it to redo the change.";

function outcomeText(outcome: ProposalOutcome): { text: string; tone: string } {
  switch (outcome.status) {
    case "applied":
      return { text: withMessage("Applied", outcome.message), tone: "success" };
    case "enqueued": {
      const key = enqueuedTaskKey(outcome);
      return {
        text: key ? `Enqueued as ${key}` : withMessage("Enqueued", outcome.message),
        tone: "success",
      };
    }
    case "started":
      return { text: withMessage("Started", outcome.message), tone: "success" };
    case "dispatched":
      return { text: withMessage("Sent to DevIntern", outcome.message), tone: "success" };
    case "rejected":
      return { text: withMessage("Rejected", outcome.message), tone: "danger" };
    case "conflict":
      return { text: `Conflict: ${CONFLICT_TEXT}`, tone: "warning" };
    case "discarded":
      return { text: "Discarded", tone: "neutral" };
    case "failed":
      return {
        text: outcome.autoApplied
          ? `Auto-apply failed: ${outcome.message}`
          : withMessage("Could not apply", outcome.message),
        tone: "danger",
      };
    case "error":
      return { text: `Could not reach the dashboard: ${outcome.message}`, tone: "danger" };
  }
}

function withMessage(head: string, message: string): string {
  return message ? `${head}: ${message}` : head;
}

const TONE_CLASS: Record<string, string> = {
  success: "border-success-border bg-success-subtle text-success",
  danger: "border-danger-border bg-danger-subtle text-danger",
  warning: "border-warning-border bg-warning-subtle text-warning",
  neutral: "border-neutral-border bg-neutral-subtle text-neutral",
};

const AUTO_APPLIED_NOTE = "Applied automatically ([assistant] auto_apply is on).";

function OutcomeNotice({
  outcome,
  runLink,
}: {
  outcome: ProposalOutcome;
  /** Link to the run a dispatched request started, once it exists. */
  runLink?: ReactNode;
}) {
  const { text, tone } = outcomeText(outcome);
  // A failed auto-apply says so in its own text.
  const auto =
    outcome.status !== "failed" && "autoApplied" in outcome && outcome.autoApplied === true;
  return (
    <p
      role="status"
      data-outcome={outcome.status}
      data-auto-applied={auto ? "true" : undefined}
      className={cn("rounded-md border px-2.5 py-1.5 text-xs", TONE_CLASS[tone])}
    >
      {text}
      {outcome.status === "dispatched" && outcome.url ? (
        <>
          {" "}
          <a className="underline" href={outcome.url} target="_blank" rel="noreferrer">
            View comment
          </a>
        </>
      ) : null}
      {runLink}
      {auto ? <span className="mt-1 block opacity-80">{AUTO_APPLIED_NOTE}</span> : null}
    </p>
  );
}

interface FrameProps {
  icon: ReactNode;
  title: string;
  proposal: Proposal;
  children?: ReactNode;
  outcome: ProposalOutcome | undefined;
  /** Link to the run the proposal started, shown with the outcome. */
  runLink?: ReactNode;
  actions: ReactNode;
  settled: boolean;
}

function ProposalFrame({
  icon,
  title,
  proposal,
  children,
  outcome,
  runLink,
  actions,
  settled,
}: FrameProps) {
  return (
    <section
      className="w-full space-y-2.5 rounded-lg border border-border-strong bg-card p-3"
      data-proposal-id={proposal.proposalId}
      data-proposal-kind={proposal.kind}
      aria-label={title}
    >
      <header className="flex items-center gap-2 text-xs font-semibold text-foreground">
        <span className="text-primary" aria-hidden="true">
          {icon}
        </span>
        {title}
      </header>
      {proposal.rationale ? (
        <Response mode="static" className="[&_p]:whitespace-pre-wrap">
          {proposal.rationale}
        </Response>
      ) : null}
      {children}
      {outcome ? <OutcomeNotice outcome={outcome} runLink={runLink} /> : null}
      {settled ? null : <div className="flex flex-wrap gap-2">{actions}</div>}
    </section>
  );
}

/**
 * Apply and discard buttons, disabled with the read-only tooltip when this
 * device lacks `level` (admin for config and prompt changes, act for tasks
 * and runs).
 */
function ActionButtons({
  primary,
  secondary,
  pending,
  onAct,
  level,
}: {
  primary: string;
  secondary: string;
  pending: Action | null;
  onAct: (action: Action) => void;
  level: AccessLevel;
}) {
  const gate = useAccessGate(level);
  return (
    <>
      <Button
        type="button"
        size="sm"
        disabled={pending !== null || !gate.allowed}
        title={gate.hint}
        aria-busy={pending === "apply"}
        onClick={() => onAct("apply")}
      >
        {pending === "apply" ? `${primary}…` : primary}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={pending !== null || !gate.allowed}
        title={gate.hint}
        aria-busy={pending === "discard"}
        onClick={() => onAct("discard")}
      >
        {secondary}
      </Button>
    </>
  );
}

export function ConfigChangeCard({ proposal }: { proposal: ConfigChangeProposal }) {
  const { outcome, pending, settled, act } = useProposalAction(proposal);
  return (
    <ProposalFrame
      icon={<FileDiff className="size-4" />}
      title="Proposed configuration change"
      proposal={proposal}
      outcome={outcome}
      settled={settled}
      actions={
        <ActionButtons
          primary="Apply"
          secondary="Discard"
          level="admin"
          pending={pending}
          onAct={(action) => void act(action)}
        />
      }
    >
      <DiffBlock diff={proposal.diff} />
    </ProposalFrame>
  );
}

export function AutomationPromptCard({ proposal }: { proposal: AutomationPromptProposal }) {
  const { outcome, pending, settled, act } = useProposalAction(proposal);
  const shared = proposal.automationIds.length > 1;
  return (
    <ProposalFrame
      icon={<FilePen className="size-4" />}
      title="Proposed prompt change"
      proposal={proposal}
      outcome={outcome}
      settled={settled}
      actions={
        <ActionButtons
          primary="Apply"
          secondary="Discard"
          level="admin"
          pending={pending}
          onAct={(action) => void act(action)}
        />
      }
    >
      <p className="text-xs text-muted-foreground" data-testid="proposal-prompt-target">
        <span className="font-mono text-foreground">{proposal.path}</span>
        {shared ? ", shared by automations " : ", used by automation "}
        {proposal.automationIds.map((id, index) => (
          <span key={id}>
            {index > 0 ? ", " : null}
            <a className="font-mono text-primary" href={automationHash(id)}>
              {id}
            </a>
          </span>
        ))}
        {shared ? ". The change affects all of them." : "."}
      </p>
      <DiffBlock diff={proposal.diff} />
    </ProposalFrame>
  );
}

export function TaskProposalCard({ proposal }: { proposal: TaskProposal }) {
  const { outcome, pending, settled, act } = useProposalAction(proposal);
  const [title, setTitle] = useState(proposal.title);
  const [body, setBody] = useState(proposal.body);
  const locked = settled || pending !== null;
  const id = `proposal-${proposal.proposalId}`;
  return (
    <ProposalFrame
      icon={<ListPlus className="size-4" />}
      title="Proposed task"
      proposal={proposal}
      outcome={outcome}
      settled={settled}
      actions={
        <ActionButtons
          primary="Delegate"
          secondary="Discard"
          level="act"
          pending={pending}
          onAct={(action) => void act(action, action === "apply" ? { title, body } : undefined)}
        />
      }
    >
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs">
        <dt className="text-subtle-foreground">Repository</dt>
        <dd className="font-mono text-foreground" data-testid="proposal-repo">
          {proposal.repo}
        </dd>
      </dl>
      <label className="block space-y-1 text-xs text-muted-foreground" htmlFor={`${id}-title`}>
        <span>Title</span>
        <Input
          id={`${id}-title`}
          value={title}
          disabled={locked}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <label className="block space-y-1 text-xs text-muted-foreground" htmlFor={`${id}-body`}>
        <span>Description</span>
        <textarea
          id={`${id}-body`}
          className="block max-h-60 min-h-20 w-full resize-y rounded-md border border-input bg-input/30 px-2 py-1.5 text-xs leading-relaxed text-foreground outline-none [field-sizing:content] focus-visible:border-ring disabled:opacity-60"
          value={body}
          disabled={locked}
          onChange={(event) => setBody(event.target.value)}
        />
      </label>
    </ProposalFrame>
  );
}

export function RunAutomationCard({ proposal }: { proposal: RunAutomationProposal }) {
  const { outcome, pending, settled, act } = useProposalAction(proposal);
  return (
    <ProposalFrame
      icon={<Play className="size-4" />}
      title="Run an automation"
      proposal={proposal}
      outcome={outcome}
      settled={settled}
      actions={
        <ActionButtons
          primary="Run now"
          secondary="Dismiss"
          level="act"
          pending={pending}
          onAct={(action) => void act(action)}
        />
      }
    >
      <p className="text-xs text-muted-foreground">
        Automation{" "}
        <a className="font-mono text-primary" href={automationHash(proposal.automationId)}>
          {proposal.automationId}
        </a>
      </p>
    </ProposalFrame>
  );
}

/** Link to the run a dispatched request started, with its live status. */
function FeedbackRunLink({
  proposal,
  outcome,
}: {
  proposal: PrFeedbackProposal;
  outcome?: ProposalOutcome;
}) {
  const dispatched = outcome?.status === "dispatched";
  const run = useFeedbackRun(
    proposal.proposalId,
    dispatched,
    outcome?.status === "dispatched" ? outcome.runId : undefined,
  );
  if (!dispatched) return null;
  if (!run) return <span className="mt-1 block opacity-80">Waiting for the run to start…</span>;
  return (
    <span className="mt-1 block">
      <a className="underline" href={runHash(run.id)} data-testid="proposal-run">
        Run #{run.id}
      </a>{" "}
      <span className="opacity-80" data-testid="proposal-run-status">
        {run.status.replace(/_/g, " ")}
      </span>
    </span>
  );
}

/**
 * "Ask DevIntern for changes": the request to send, editable until it is
 * sent. Sending queues a PR feedback run on the worker straight away; the
 * optional checkbox also posts the text as a PR comment for teammates.
 */
export function PrFeedbackCard({ proposal }: { proposal: PrFeedbackProposal }) {
  const { outcome, pending, settled, act } = useProposalAction(proposal);
  const [body, setBody] = useState(proposal.body);
  const [alsoPostComment, setAlsoPostComment] = useState(false);
  const locked = settled || pending !== null;
  const id = `proposal-${proposal.proposalId}`;
  return (
    <ProposalFrame
      icon={<GitPullRequest className="size-4" />}
      title="Ask DevIntern for changes"
      proposal={proposal}
      outcome={outcome}
      runLink={<FeedbackRunLink proposal={proposal} outcome={outcome} />}
      settled={settled}
      actions={
        <ActionButtons
          primary="Send to DevIntern"
          secondary="Discard"
          level="act"
          pending={pending}
          onAct={(action) =>
            void act(action, action === "apply" ? { body, alsoPostComment } : undefined)
          }
        />
      }
    >
      <p className="text-xs text-muted-foreground">
        On{" "}
        <a
          className="font-mono text-primary"
          href={proposal.prUrl}
          target="_blank"
          rel="noreferrer"
          data-testid="proposal-pr"
        >
          {proposal.repo}#{proposal.prNumber}
        </a>
        . Sent straight to the worker as a change request, with no comment on the PR unless you ask
        for one.
      </p>
      <label className="block space-y-1 text-xs text-muted-foreground" htmlFor={`${id}-comment`}>
        <span>Request</span>
        <textarea
          id={`${id}-comment`}
          className="block max-h-60 min-h-20 w-full resize-y rounded-md border border-input bg-input/30 px-2 py-1.5 text-xs leading-relaxed text-foreground outline-none [field-sizing:content] focus-visible:border-ring disabled:opacity-60"
          value={body}
          disabled={locked}
          onChange={(event) => setBody(event.target.value)}
        />
      </label>
      <label
        className="flex items-center gap-2 text-xs text-muted-foreground"
        htmlFor={`${id}-also-post`}
      >
        <input
          id={`${id}-also-post`}
          type="checkbox"
          checked={alsoPostComment}
          disabled={locked}
          onChange={(event) => setAlsoPostComment(event.target.checked)}
        />
        Also post as PR comment
      </label>
    </ProposalFrame>
  );
}

/** The card for any proposal. */
export function ProposalCard({ proposal }: { proposal: Proposal }) {
  switch (proposal.kind) {
    case "config":
      return <ConfigChangeCard proposal={proposal} />;
    case "automationPrompt":
      return <AutomationPromptCard proposal={proposal} />;
    case "task":
      return <TaskProposalCard proposal={proposal} />;
    case "runAutomation":
      return <RunAutomationCard proposal={proposal} />;
    case "prFeedback":
      return <PrFeedbackCard proposal={proposal} />;
  }
}
