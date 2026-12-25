import type { TaskMessage } from "@/lib/api-tasks";
import { formatTime } from "@/lib/utils";

/** Replies people sent when re-queueing an ad-hoc task, oldest first; nothing without any. */
export function TaskMessages({ messages }: { messages?: TaskMessage[] }) {
  if (!messages || messages.length === 0) return null;
  return (
    <section aria-label="Messages" className="space-y-2">
      <h3 className="section-title">Messages</h3>
      <ul className="space-y-3">
        {messages.map((reply) => (
          <li key={`${reply.createdAt}-${reply.actor}`} className="min-w-0 text-[0.8125rem]">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span>{reply.actor}</span>
              <span className="tabular text-xs text-subtle-foreground">
                {formatTime(reply.createdAt)}
              </span>
            </div>
            {reply.stopReason ? (
              <p className="mt-0.5 text-xs [overflow-wrap:anywhere] text-muted-foreground">
                In reply to: {reply.stopReason}
              </p>
            ) : null}
            <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{reply.message}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
