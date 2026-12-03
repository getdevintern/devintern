/**
 * Tool (AI Elements pattern): a collapsible card for one tool call, showing
 * the tool name, a one-line summary of its arguments and its state; expanded,
 * the full input and the output or error.
 */

import {
  CheckCircle2,
  ChevronDownIcon,
  CircleDashed,
  Loader2,
  WrenchIcon,
  XCircle,
} from "lucide-react";
import type { ReactNode } from "react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

export type ToolState =
  | "input-streaming"
  | "input-available"
  | "approval-requested"
  | "approval-responded"
  | "output-available"
  | "output-error"
  | "output-denied";

const STATE_META: Record<ToolState, { label: string; icon: ReactNode; tone: string }> = {
  "input-streaming": {
    label: "Preparing",
    icon: <CircleDashed className="size-3.5" />,
    tone: "text-muted-foreground",
  },
  "input-available": {
    label: "Running",
    icon: <Loader2 className="size-3.5 motion-safe:animate-spin" />,
    tone: "text-info",
  },
  "approval-requested": {
    label: "Waiting",
    icon: <CircleDashed className="size-3.5" />,
    tone: "text-warning",
  },
  "approval-responded": {
    label: "Running",
    icon: <Loader2 className="size-3.5 motion-safe:animate-spin" />,
    tone: "text-info",
  },
  "output-available": {
    label: "Done",
    icon: <CheckCircle2 className="size-3.5" />,
    tone: "text-success",
  },
  "output-error": { label: "Failed", icon: <XCircle className="size-3.5" />, tone: "text-danger" },
  "output-denied": {
    label: "Denied",
    icon: <XCircle className="size-3.5" />,
    tone: "text-warning",
  },
};

const SUMMARY_MAX = 80;

/** One-line summary of tool arguments, e.g. `path: "a.ts", limit: 20`. */
export function summarizeToolInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input !== "object") return truncate(String(input));
  const entries = Object.entries(input as Record<string, unknown>).map(
    ([key, value]) =>
      `${key}: ${typeof value === "string" ? JSON.stringify(value) : compact(value)}`,
  );
  return truncate(entries.join(", "));
}

function compact(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function truncate(text: string): string {
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text;
}

/** `mcp__devintern__get_workspace` reads as `get_workspace (devintern)`. */
export function displayToolName(name: string): string {
  const match = name.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/);
  return match ? `${match[2]} (${match[1]})` : name;
}

function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

interface ToolProps {
  name: string;
  state: ToolState;
  input: unknown;
  output?: unknown;
  errorText?: string;
}

export function Tool({ name, state, input, output, errorText }: ToolProps) {
  const meta = STATE_META[state];
  const summary = summarizeToolInput(input);
  return (
    <Collapsible
      className="group/tool w-full rounded-md border border-border bg-card"
      data-tool-name={name}
    >
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs">
        <WrenchIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <span className="shrink-0 font-medium text-foreground">{displayToolName(name)}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[0.6875rem] text-muted-foreground">
          {summary}
        </span>
        <span className={cn("flex shrink-0 items-center gap-1", meta.tone)}>
          {meta.icon}
          <span>{meta.label}</span>
        </span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-subtle-foreground transition-transform group-data-[state=open]/tool:rotate-180"
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 border-t border-border px-3 py-2">
        <ToolSection title="Input" body={pretty(input)} />
        {state === "output-error" && errorText ? (
          <ToolSection title="Error" body={errorText} tone="text-danger" />
        ) : null}
        {state === "output-available" ? <ToolSection title="Output" body={pretty(output)} /> : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolSection({ title, body, tone }: { title: string; body: string; tone?: string }) {
  return (
    <div>
      <div className="mb-1 text-[0.6875rem] font-medium tracking-wide text-subtle-foreground uppercase">
        {title}
      </div>
      <pre
        className={cn(
          "max-h-60 overflow-auto rounded-sm bg-muted p-2 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap break-words",
          tone ?? "text-foreground/90",
        )}
      >
        {body}
      </pre>
    </div>
  );
}
