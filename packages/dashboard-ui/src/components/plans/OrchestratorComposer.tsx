/**
 * "What should the orchestrator do?": the request goes to a new assistant chat
 * as its first message, and the assistant proposes the plan there.
 */

import { useId, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";

import { Button } from "@/components/ui/button";
import { openAssistant } from "@/lib/assistant-bus";
import { DOCS_URL } from "@/lib/feedback-links";
import { cn } from "@/lib/utils";

import { usePlanAssistant } from "./use-plan-assistant";
import type { PlanAssistant } from "./use-plan-assistant";

const TITLE = "What should the orchestrator do?";

/** Docs page about setting up the dashboard assistant. */
const ASSISTANT_SETUP_URL = `${DOCS_URL}/dashboard-assistant`;

function ComposerForm({
  compact,
  disabled,
  paused = false,
  onSubmit,
}: {
  /** One line until focused or typed into. */
  compact: boolean;
  disabled: boolean;
  /** Typing is allowed but nothing can be sent, so the text stays here. */
  paused?: boolean;
  onSubmit?: (text: string) => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [focused, setFocused] = useState(false);
  const collapsed = compact && !focused && text === "";
  const request = text.trim();

  const submit = () => {
    if (disabled || paused || !request) return;
    onSubmit?.(request);
    setText("");
  };
  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    submit();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <form onSubmit={onFormSubmit} className="space-y-2" data-collapsed={collapsed}>
      <label htmlFor={id} className={cn("block text-sm font-semibold", collapsed && "sr-only")}>
        {TITLE}
      </label>
      <div className={cn("flex gap-2", collapsed ? "items-center" : "flex-col items-end")}>
        <textarea
          id={id}
          className="w-full resize-y rounded-md border border-border bg-background px-3 py-1.5 text-[0.8125rem] disabled:opacity-60"
          rows={collapsed ? 1 : 3}
          placeholder={collapsed ? TITLE : "Describe the work, its goal and any constraints"}
          value={text}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={onKeyDown}
        />
        <Button type="submit" size="sm" disabled={disabled || paused || !request}>
          Plan it
        </Button>
      </div>
    </form>
  );
}

function Unavailable({ assistant }: { assistant: PlanAssistant }) {
  if (!("reason" in assistant)) return null;
  return (
    <p className="text-xs text-muted-foreground" data-testid="composer-unavailable">
      {assistant.reason}
      {assistant.state === "not-set-up" ? (
        <>
          {" "}
          <a
            className="text-primary underline-offset-2 hover:underline"
            href={ASSISTANT_SETUP_URL}
            target="_blank"
            rel="noreferrer"
          >
            Set up the assistant
          </a>
        </>
      ) : null}
    </p>
  );
}

export function OrchestratorComposer({ compact = false }: { compact?: boolean }) {
  const assistant = usePlanAssistant();
  const paused = assistant.state === "ready" ? assistant.paused : null;
  return (
    <section className="space-y-2 rounded-lg border border-border bg-card p-3">
      <ComposerForm
        compact={compact}
        disabled={assistant.state !== "ready"}
        paused={paused !== null}
        onSubmit={(draft) =>
          openAssistant({
            kind: "workspace",
            pageContext: { kind: "orchestrator" },
            draft,
            send: true,
          })
        }
      />
      <Unavailable assistant={assistant} />
      {paused ? <p className="text-xs text-muted-foreground">{paused}</p> : null}
    </section>
  );
}

/** The demo has no assistant to plan with: the composer is shown, disabled. */
export function DemoComposer() {
  return (
    <section className="space-y-2 rounded-lg border border-border bg-card p-3">
      <ComposerForm compact={false} disabled />
      <p className="text-xs text-muted-foreground">Try DevIntern on your repo to run plans.</p>
    </section>
  );
}
