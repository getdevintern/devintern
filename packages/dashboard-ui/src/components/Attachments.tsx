/** The attached-file list and the "attach" control shared by every composer. */

import { useRef } from "react";
import type { ChangeEvent } from "react";
import { Paperclip, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { formatBytes } from "@/lib/attachments";
import type { DraftAttachment } from "@/lib/attachments";

/** The files waiting to be sent, each removable. Renders nothing without files. */
export function AttachmentList({
  files,
  disabled = false,
  onRemove,
}: {
  files: readonly DraftAttachment[];
  disabled?: boolean;
  onRemove: (index: number) => void;
}) {
  // Stable React keys for attached files (the same file may be attached twice).
  const keys = useRef(new WeakMap<DraftAttachment, number>());
  const nextKey = useRef(0);
  const keyOf = (file: DraftAttachment) => {
    let key = keys.current.get(file);
    if (key === undefined) {
      key = ++nextKey.current;
      keys.current.set(file, key);
    }
    return key;
  };
  if (files.length === 0) return null;
  return (
    <ul className="flex w-full flex-col gap-1" aria-label="Attached files">
      {files.map((file, index) => (
        <li
          key={keyOf(file)}
          className="flex items-center gap-2 rounded-md border border-border px-2 py-1 text-xs"
        >
          <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-mono">{file.name}</span>
          <span className="shrink-0 text-subtle-foreground tabular-nums">
            {formatBytes(file.size)}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-6"
            onClick={() => onRemove(index)}
            disabled={disabled}
            aria-label={`Remove ${file.name}`}
          >
            <X aria-hidden="true" />
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** A hidden file input behind a button: a paperclip, or a labelled one with `label`. */
export function AttachButton({
  id,
  label,
  disabled = false,
  onAdd,
}: {
  id?: string;
  label?: string;
  disabled?: boolean;
  onAdd: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const onPicked = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length > 0) onAdd(files);
    // Allow picking the same file again after removing it.
    event.target.value = "";
  };
  return (
    <>
      <input
        ref={input}
        id={id}
        type="file"
        multiple
        className="sr-only"
        tabIndex={label ? undefined : -1}
        aria-label={id ? undefined : "Files to attach"}
        onChange={onPicked}
        disabled={disabled}
      />
      <Button
        type="button"
        variant={label ? "outline" : "ghost"}
        size={label ? "sm" : "icon"}
        aria-label={label ? undefined : "Attach files"}
        title={label ? undefined : "Attach files"}
        onClick={() => input.current?.click()}
        disabled={disabled}
      >
        <Paperclip aria-hidden="true" />
        {label}
      </Button>
    </>
  );
}
