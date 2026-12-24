/**
 * Prompt Input (AI Elements pattern): an auto-growing textarea with a submit
 * button that turns into Stop while a reply streams. Enter sends; Shift+Enter
 * adds a line.
 */

import type { ClipboardEvent, FormEvent, KeyboardEvent, ReactNode } from "react";
import { ArrowUp, Square } from "lucide-react";

import { AttachButton, AttachmentList } from "@/components/Attachments";
import { Button } from "@/components/ui/button";
import { attachmentsError, pastedFiles } from "@/lib/attachments";
import { cn } from "@/lib/utils";

interface PromptInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (text: string) => void;
  /** Files to send with the message. */
  files: readonly File[];
  onFilesChange: (files: File[]) => void;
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
  files,
  onFilesChange,
  onStop,
  busy,
  disabled = false,
  placeholder = "Ask the assistant…",
  header,
  disabledNotice,
}: PromptInputProps) {
  const fileProblem = attachmentsError(files);
  const canSend = !disabled && !busy && value.trim() !== "" && !fileProblem;
  const addFiles = (added: File[]) => onFilesChange([...files, ...added]);
  // A pasted screenshot becomes an attachment instead of being dropped.
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = pastedFiles(event.clipboardData);
    if (pasted.length === 0) return;
    event.preventDefault();
    addFiles(pasted);
  };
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
      <AttachmentList
        files={files}
        onRemove={(index) => onFilesChange(files.filter((_, at) => at !== index))}
      />
      {fileProblem ? (
        <p role="alert" className="px-1 text-xs text-danger">
          {fileProblem}
        </p>
      ) : null}
      <div className="flex items-end gap-2">
        <AttachButton disabled={disabled} onAdd={addFiles} />
        <textarea
          aria-label="Message the assistant"
          className="max-h-40 min-h-9 flex-1 resize-none bg-transparent px-1 py-1.5 text-[0.8125rem] leading-relaxed text-foreground outline-none [field-sizing:content] placeholder:text-subtle-foreground disabled:cursor-not-allowed"
          rows={1}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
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
