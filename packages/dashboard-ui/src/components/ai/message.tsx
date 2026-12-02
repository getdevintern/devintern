/**
 * Message (AI Elements pattern): one chat turn. User turns sit right in a
 * tinted bubble; assistant turns run full width without a bubble.
 */

import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

type MessageProps = ComponentProps<"div"> & { from: "user" | "assistant" | "system" };

export function Message({ className, from, ...props }: MessageProps) {
  return (
    <div
      data-role={from}
      className={cn(
        "group flex w-full flex-col gap-2",
        from === "user" ? "items-end" : "items-start",
        className,
      )}
      {...props}
    />
  );
}

export function MessageContent({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-2 text-[0.8125rem] leading-relaxed text-foreground",
        "group-data-[role=user]:max-w-[85%] group-data-[role=user]:rounded-lg group-data-[role=user]:border group-data-[role=user]:border-border group-data-[role=user]:bg-raised group-data-[role=user]:px-3 group-data-[role=user]:py-2 group-data-[role=user]:whitespace-pre-wrap",
        "group-data-[role=assistant]:w-full",
        className,
      )}
      {...props}
    />
  );
}
