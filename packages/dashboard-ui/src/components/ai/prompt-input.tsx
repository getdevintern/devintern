/**
 * Prompt Input (AI Elements pattern): an auto-growing textarea with a submit
 * button that turns into Stop while a reply streams. Enter sends; Shift+Enter
 * adds a line.
 */

import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import { ArrowUp, Square } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface PromptInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (text: string) => void;
  onStop: () => void;
  /** A reply is in flight: the button stops it instead of sending. */
  busy: boolean;
  disabled?: boolean;
  placeholder?: string;
  /** Rendered above the textarea (e.g. the context chip). */
  header?: ReactNode;
  /** Shown under the input when typing is disabled. */
  disabledNotice?: ReactNode;
}

export function PromptInput({
  value,
  onChange,
  onSubmit,
  onStop,
  busy,
  disabled = false,
  placeholder = "Ask the assistant…",
  header,
  disabledNotice,
}: PromptInputProps) {
  const canSend = !disabled && !busy && value.trim() !== "";
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (canSend) onSubmit(value.trim());
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };
  return (
    <form
      onSubmit={submit}
      className={cn(
        "flex flex-col gap-2 rounded-lg border border-border-strong bg-card p-2 focus-within:border-ring",
        disabled && "opacity-70",
      )}
    >
      {header}
      <div className="flex items-end gap-2">
        <textarea
          aria-label="Message the assistant"
          className="max-h-40 min-h-9 flex-1 resize-none bg-transparent px-1 py-1.5 text-[0.8125rem] leading-relaxed text-foreground outline-none [field-sizing:content] placeholder:text-subtle-foreground disabled:cursor-not-allowed"
          rows={1}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {busy ? (
          <Button type="button" size="icon" variant="outline" aria-label="Stop" onClick={onStop}>
            <Square className="fill-current" />
          </Button>
        ) : (
          <Button type="submit" size="icon" aria-label="Send" disabled={!canSend}>
            <ArrowUp />
          </Button>
        )}
      </div>
      {disabled && disabledNotice ? (
        <p role="status" className="px-1 text-xs text-warning">
          {disabledNotice}
        </p>
      ) : null}
    </form>
  );
}
