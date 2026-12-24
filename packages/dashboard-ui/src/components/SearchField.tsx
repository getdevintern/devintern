import { useRef } from "react";
import type { ComponentProps } from "react";
import { Search, X } from "lucide-react";

import { cn } from "@/lib/utils";

/** Search input with an icon and a clear button that hands focus back to the input. */
export function SearchField({
  value,
  onChange,
  onClear = () => onChange(""),
  className,
  ...props
}: Omit<ComponentProps<"input">, "type" | "value" | "onChange" | "ref"> & {
  value: string;
  onChange: (next: string) => void;
  onClear?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className={cn("search-field", className)}>
      <Search className="search-field-icon size-4" aria-hidden="true" />
      <input
        {...props}
        ref={input}
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value ? (
        <button
          type="button"
          className="search-field-clear"
          aria-label="Clear search"
          onClick={() => {
            onClear();
            input.current?.focus();
          }}
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
