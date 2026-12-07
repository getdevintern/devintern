import { useState } from "react";

import { Button } from "@/components/ui/button";
import { MarkdownText } from "@/lib/markdown";
import { formatPastTime } from "@/lib/utils";
import type { PlanQuestion } from "@/lib/plans";

/** Answers one question; resolves to an error message, or null on success. */
export type AnswerHandler = (questionId: number, answer: string) => Promise<string | null>;

/** One open question: its suggested answers as buttons, or free text. */
export function QuestionCard({
  question,
  onAnswer,
  disabled,
  hint,
}: {
  question: PlanQuestion;
  onAnswer: AnswerHandler;
  disabled?: boolean;
  hint?: string;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (answer: string) => {
    if (!answer.trim()) return;
    setBusy(true);
    setError(null);
    const failure = await onAnswer(question.id, answer);
    if (failure) setError(failure);
    else setText("");
    setBusy(false);
  };
  const blocked = disabled || busy;
  return (
    <li
      data-question={question.id}
      className="space-y-2 rounded-md border border-attention-border bg-attention-subtle px-3 py-2.5 text-[0.8125rem]"
    >
      <MarkdownText>{question.question}</MarkdownText>
      <p className="text-xs text-muted-foreground">
        {question.localId ? `About ${question.localId} · ` : ""}asked{" "}
        {formatPastTime(question.createdAt)} by{" "}
        {question.askedBy.startsWith("supervisor") ? "the supervisor" : "DevIntern"}
      </p>
      {question.options.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {question.options.map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              variant="outline"
              disabled={blocked}
              title={hint}
              onClick={() => void send(option)}
            >
              {option}
            </Button>
          ))}
        </div>
      ) : null}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void send(text);
        }}
      >
        <textarea
          aria-label={`Answer to question ${question.id}`}
          className="min-h-9 flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm"
          rows={1}
          value={text}
          disabled={blocked}
          placeholder="Or answer in your own words"
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={blocked || !text.trim()} title={hint}>
          Send answer
        </Button>
      </form>
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
    </li>
  );
}

/** The plan's questions: open ones as cards, answered ones folded away. */
export function QuestionCards({
  questions,
  onAnswer,
  disabled,
  hint,
}: {
  questions: PlanQuestion[];
  onAnswer?: AnswerHandler;
  disabled?: boolean;
  hint?: string;
}) {
  const open = questions.filter((question) => question.status === "open");
  const answered = questions.filter((question) => question.status === "answered");
  if (questions.length === 0) return null;
  return (
    <section aria-label="Questions" className="space-y-2">
      <h3 className="text-xs font-semibold uppercase text-muted-foreground">
        Questions {open.length > 0 ? `(${open.length} open)` : ""}
      </h3>
      {open.length > 0 && onAnswer ? (
        <ul className="space-y-2">
          {open.map((question) => (
            <QuestionCard
              key={question.id}
              question={question}
              onAnswer={onAnswer}
              disabled={disabled}
              hint={hint}
            />
          ))}
        </ul>
      ) : null}
      {answered.length > 0 ? (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">
            Answered ({answered.length})
          </summary>
          <ul className="mt-2 space-y-1.5">
            {answered.map((question) => (
              <li key={question.id} data-answered={question.id}>
                <MarkdownText>{question.question}</MarkdownText>
                <div className="flex gap-1 text-muted-foreground">
                  <span aria-hidden="true">→</span>
                  <MarkdownText>{question.answer ?? ""}</MarkdownText>
                </div>
                <span className="block text-subtle-foreground">
                  answered by {question.answeredBy ?? "a person"}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
