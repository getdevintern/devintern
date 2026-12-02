/** Suggestion (AI Elements pattern): starter-prompt chips. */

import type { ComponentProps } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function Suggestions({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("flex flex-wrap justify-center gap-2", className)} {...props} />;
}

type SuggestionProps = Omit<ComponentProps<typeof Button>, "onClick"> & {
  suggestion: string;
  onPick: (suggestion: string) => void;
};

export function Suggestion({ suggestion, onPick, className, ...props }: SuggestionProps) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn("h-auto rounded-full px-3 py-1.5 text-left whitespace-normal", className)}
      onClick={() => onPick(suggestion)}
      {...props}
    >
      {suggestion}
    </Button>
  );
}
