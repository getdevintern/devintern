/**
 * Reasoning (AI Elements pattern): the model's thinking, collapsed by
 * default behind a "Thinking…" / "Thought process" trigger.
 */

import { BrainIcon, ChevronDownIcon } from "lucide-react";

import { Response } from "@/components/ai/response";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

interface ReasoningProps {
  text: string;
  /** Still streaming: the trigger says "Thinking…". */
  isStreaming?: boolean;
  defaultOpen?: boolean;
}

export function Reasoning({ text, isStreaming = false, defaultOpen = false }: ReasoningProps) {
  return (
    <Collapsible defaultOpen={defaultOpen} className="group/reasoning w-full">
      <CollapsibleTrigger className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
        <BrainIcon className="size-3.5" aria-hidden="true" />
        <span>{isStreaming ? "Thinking…" : "Thought process"}</span>
        <ChevronDownIcon
          className="size-3.5 transition-transform group-data-[state=open]/reasoning:rotate-180"
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 border-l-2 border-border pl-3">
        <Response
          isAnimating={isStreaming}
          className="text-xs text-muted-foreground [&_p]:whitespace-pre-wrap"
        >
          {text}
        </Response>
      </CollapsibleContent>
    </Collapsible>
  );
}
