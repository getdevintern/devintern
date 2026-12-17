import { CodeAndLinks, MarkdownText } from "@/lib/markdown";
import { closedByLabel } from "@/lib/plans";
import type { PlanQuestion, PlanTaskDecision } from "@/lib/plans";
import { formatPastTime } from "@/lib/utils";

/** Questions longer than this, or spanning lines, start collapsed. */
const LONG_QUESTION_CHARS = 160;

function AnsweredQuestion({ question }: { question: PlanQuestion }) {
  const asked = question.question.trim();
  const long = asked.length > LONG_QUESTION_CHARS || asked.includes("\n");
  return (
    <li data-resolution="answered" className="space-y-0.5">
      {long ? (
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            Question #{question.id}: {asked.split("\n")[0]!.slice(0, 80)}…
          </summary>
          <MarkdownText className="mt-1 text-muted-foreground">{asked}</MarkdownText>
        </details>
      ) : (
        <MarkdownText className="text-muted-foreground">{asked}</MarkdownText>
      )}
      <div className="flex gap-1">
        <span className="font-medium">
          {question.answeredBy?.startsWith("dismissed:") ? "Dismissed" : "Answer:"}
        </span>
        <MarkdownText className="min-w-0">{question.answer ?? ""}</MarkdownText>
      </div>
      <span className="block text-subtle-foreground">
        {closedByLabel(question)}
        {question.answeredAt !== undefined ? ` ${formatPastTime(question.answeredAt)}` : ""}
      </span>
    </li>
  );
}

/** Points at the question's card; a plain anchor would replace the page's hash route. */
function OpenQuestion({ question }: { question: PlanQuestion }) {
  return (
    <li data-resolution="open" className="text-warning">
      Question #{question.id} is waiting for your answer in the{" "}
      <button
        type="button"
        className="cursor-pointer underline underline-offset-2"
        onClick={() =>
          document
            .querySelector(`[data-question="${question.id}"]`)
            ?.scrollIntoView({ block: "center" })
        }
      >
        Questions section
      </button>
      .
    </li>
  );
}

function headline(decision: PlanTaskDecision): string {
  switch (decision.kind) {
    case "follow_up":
      return `Supervisor added follow-up task \`${decision.localId}\`${decision.title ? `: ${decision.title}` : ""}`;
    case "accepted":
      return "Supervisor accepted the review gaps without a change";
    case "contract_amended":
      return "Supervisor amended the contract";
  }
}

function Decision({ decision }: { decision: PlanTaskDecision }) {
  return (
    <li data-resolution={decision.kind} className="space-y-0.5">
      <span className="font-medium">
        <CodeAndLinks>{headline(decision)}</CodeAndLinks>
      </span>{" "}
      <span className="text-subtle-foreground">{formatPastTime(decision.at)}</span>
      {decision.reason ? (
        <MarkdownText className="text-muted-foreground">{decision.reason}</MarkdownText>
      ) : null}
    </li>
  );
}

/**
 * How a task's review findings were handled: the questions about it and the
 * supervisor's decisions, oldest first. Renders nothing when there are none.
 */
export function TaskResolution({
  questions,
  decisions,
}: {
  questions: PlanQuestion[];
  decisions: PlanTaskDecision[];
}) {
  if (questions.length === 0 && decisions.length === 0) return null;
  const entries = [
    ...questions.map((question) => ({
      at: question.answeredAt ?? question.createdAt,
      node:
        question.status === "open" ? (
          <OpenQuestion key={`q${question.id}`} question={question} />
        ) : (
          <AnsweredQuestion key={`q${question.id}`} question={question} />
        ),
    })),
    ...decisions.map((decision) => ({
      at: decision.at,
      node: <Decision key={`d${decision.eventId}`} decision={decision} />,
    })),
  ].sort((a, b) => a.at - b.at);
  return (
    <div data-testid="task-resolution" className="mt-1 border-l-2 border-border pl-2 text-xs">
      <p className="font-medium text-muted-foreground">How this was addressed</p>
      <ul className="mt-1 space-y-1.5">{entries.map((entry) => entry.node)}</ul>
    </div>
  );
}
