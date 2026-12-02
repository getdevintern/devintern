/**
 * Conversation (AI Elements pattern): the scrolling message list. It sticks
 * to the bottom while new content streams in, unless the reader has scrolled
 * up, and offers a jump back to the latest message.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import { ArrowDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Distance from the bottom (px) that still counts as "at the bottom". */
const STICK_THRESHOLD = 48;

type ConversationProps = ComponentProps<"div"> & {
  /** Changes whenever content grows (e.g. message count + streamed length). */
  contentKey: unknown;
  children: ReactNode;
};

export function Conversation({ className, contentKey, children, ...props }: ConversationProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    if (atBottom) scrollToBottom();
  }, [contentKey, atBottom, scrollToBottom]);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD);
  };

  return (
    <div className={cn("relative min-h-0 flex-1", className)} {...props}>
      <div
        ref={ref}
        onScroll={onScroll}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        className="h-full overflow-y-auto overscroll-contain px-4 py-4"
      >
        <div className="flex flex-col gap-5">{children}</div>
      </div>
      {atBottom ? null : (
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          aria-label="Scroll to latest"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-md"
          onClick={() => {
            setAtBottom(true);
            scrollToBottom();
          }}
        >
          <ArrowDown />
        </Button>
      )}
    </div>
  );
}

/** Centered placeholder shown before the first message. */
export function ConversationEmptyState({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col items-center gap-2 px-2 py-6 text-center", className)}
      {...props}
    />
  );
}
