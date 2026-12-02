/**
 * Code Block (AI Elements pattern), specialised for unified diffs: each line
 * is tinted by its role (added, removed, hunk header, file header) using the
 * dashboard's status tokens, so it reads in light and dark themes alike.
 */

import { useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type DiffLineKind = "add" | "remove" | "hunk" | "file" | "context";

/** Role of one line of a unified diff. */
export function diffLineKind(line: string): DiffLineKind {
  if (line.startsWith("+++") || line.startsWith("---")) return "file";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "remove";
  return "context";
}

const LINE_CLASS: Record<DiffLineKind, string> = {
  add: "bg-success-subtle text-success",
  remove: "bg-danger-subtle text-danger",
  hunk: "text-info",
  file: "font-semibold text-muted-foreground",
  context: "text-foreground/85",
};

export function DiffBlock({ diff, className }: { diff: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const lines = diff.replace(/\n$/, "").split("\n");
  const copy = () => {
    void navigator.clipboard?.writeText(diff).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className={cn("relative rounded-md border border-border bg-muted", className)}>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="absolute top-1.5 right-1.5"
        aria-label={copied ? "Copied" : "Copy diff"}
        onClick={copy}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
      <pre
        className="max-h-80 overflow-auto py-2 font-mono text-[0.6875rem] leading-relaxed"
        aria-label="Unified diff"
      >
        <code>
          {lines.map((line, index) => {
            const kind = diffLineKind(line);
            return (
              <span
                // oxlint-disable-next-line react/no-array-index-key -- a diff's lines are static and may repeat
                key={index}
                data-diff={kind}
                className={cn("block px-3 pr-8", LINE_CLASS[kind])}
              >
                {line === "" ? " " : line}
              </span>
            );
          })}
        </code>
      </pre>
    </div>
  );
}
