import { memo } from "react";

import { MarkdownText } from "@/lib/markdown";

/**
 * A draft task's brief, collapsed until opened. The browser keeps the open
 * state, so it survives the page's polling; memoized because briefs are long
 * and every poll re-renders the page.
 */
export const TaskBrief = memo(function TaskBrief({
  title,
  brief,
}: {
  title: string;
  brief: string;
}) {
  return (
    <details data-testid="task-brief" className="min-w-0 pt-1">
      <summary className="w-fit cursor-pointer text-xs font-medium">
        Brief<span className="sr-only"> of {title}</span>
      </summary>
      <MarkdownText className="mt-2 max-w-[72ch] border-t border-border pt-2 text-[0.8125rem] leading-relaxed">
        {brief}
      </MarkdownText>
    </details>
  );
});
