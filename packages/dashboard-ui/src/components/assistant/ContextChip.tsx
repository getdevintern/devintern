import { MapPin, XIcon } from "lucide-react";

/** The page a message was asked from ("Run #42"), optionally removable. */
export function ContextChip({ label, onRemove }: { label: string; onRemove?: () => void }) {
  return (
    <span
      className="inline-flex w-fit items-center gap-1 rounded-full border border-info-border bg-info-subtle py-0.5 pr-1 pl-2 text-[0.6875rem] font-medium text-info"
      data-testid="context-chip"
    >
      <MapPin className="size-3" aria-hidden="true" />
      {label}
      {onRemove ? (
        <button
          type="button"
          className="ml-0.5 rounded-full p-0.5 hover:bg-info/20"
          aria-label={`Remove context ${label}`}
          onClick={onRemove}
        >
          <XIcon className="size-3" aria-hidden="true" />
        </button>
      ) : (
        <span className="pr-1" />
      )}
    </span>
  );
}
