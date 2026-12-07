/**
 * What the drawer shows instead of the chat when the assistant cannot run:
 * disabled (no supported harness), its status could not be read, or this
 * device may not use a workspace chat.
 */

import { BookOpen, Bot } from "lucide-react";

import type { AssistantStatus } from "@/lib/assistant-api";
import { DOCS_URL } from "@/lib/feedback-links";

/** Docs page about choosing and configuring harnesses. */
export const ASSISTANT_DOCS_URL = `${DOCS_URL}/agent-harness`;

const DEFAULT_REASON = "None of the configured agent harnesses can run the assistant.";

export function AssistantDisabled({ status }: { status: AssistantStatus }) {
  return (
    <div className="flex flex-col gap-3 p-4 text-[0.8125rem]" data-testid="assistant-disabled">
      <div className="flex items-center gap-2 font-semibold text-foreground">
        <Bot className="size-4 text-subtle-foreground" aria-hidden="true" />
        The assistant is not available
      </div>
      <p className="leading-relaxed text-muted-foreground">{status.reason ?? DEFAULT_REASON}</p>
      {status.supportedHarnesses.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-xs text-subtle-foreground">Harnesses that support the assistant:</p>
          <ul className="flex flex-wrap gap-1.5" aria-label="Supported harnesses">
            {status.supportedHarnesses.map((name) => (
              <li
                key={name}
                className="rounded-md border border-border bg-raised px-2 py-0.5 font-mono text-xs text-foreground"
              >
                {name}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="text-xs leading-relaxed text-muted-foreground">
        Install one of them, or set <code className="font-mono">[assistant] harness</code> in
        workspace.toml, then reopen this panel.
      </p>
      <a
        className="inline-flex w-fit items-center gap-1.5 text-xs text-primary underline-offset-2 hover:underline"
        href={ASSISTANT_DOCS_URL}
        target="_blank"
        rel="noreferrer"
      >
        <BookOpen className="size-3.5" aria-hidden="true" />
        Agent harness docs
      </a>
    </div>
  );
}

export function AssistantUnavailable({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col gap-2 p-4 text-[0.8125rem]" role="alert">
      <p className="font-semibold text-foreground">Could not reach the assistant</p>
      <p className="text-muted-foreground">{error}</p>
      <button
        type="button"
        className="w-fit text-xs text-primary underline-offset-2 hover:underline"
        onClick={onRetry}
      >
        Try again
      </button>
    </div>
  );
}

/**
 * Shown to a device below admin in place of a workspace chat: the workspace
 * assistant changes the configuration, so it needs admin.
 */
export function WorkspaceNeedsAdmin() {
  return (
    <div className="flex flex-col gap-2 p-4 text-[0.8125rem]" data-testid="assistant-needs-admin">
      <p className="font-semibold text-foreground">The workspace assistant needs admin access</p>
      <p className="leading-relaxed text-muted-foreground">
        Earlier chats you may open are under Chats.
      </p>
    </div>
  );
}

/**
 * Shown in place of a chat about a run, PR or automation to a device below the
 * worker's page-chat level (`admin` unless `[dashboard.access] page_chat_level`
 * lowers it): the chat runs an agent with shell access on the worker.
 */
export function PageChatNeedsAccess() {
  return (
    <div className="flex flex-col gap-2 p-4 text-[0.8125rem]" data-testid="assistant-needs-access">
      <p className="font-semibold text-foreground">
        Chats about a run, PR or plan need more access
      </p>
      <p className="leading-relaxed text-muted-foreground">
        They run an agent on the machine hosting the worker. The worker owner can open them to this
        device with page_chat_level in [dashboard.access].
      </p>
    </div>
  );
}
