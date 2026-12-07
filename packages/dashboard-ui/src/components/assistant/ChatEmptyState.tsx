/** What an empty chat shows: it depends on what the chat was opened about. */

import { Sparkles } from "lucide-react";

import { ConversationEmptyState } from "@/components/ai/conversation";
import { Suggestion, Suggestions } from "@/components/ai/suggestion";
import { contextLabel } from "@/lib/assistant-context";
import type { AssistantContext } from "@/lib/assistant-context";

/** Chips on an empty chat: common workspace setup, automation and troubleshooting asks. */
export const STARTER_PROMPTS = [
  "Add a weekly dependency-update automation",
  "Suggest automations for my repositories",
  "Add a new repository to my workspace",
  "Connect another task tracker",
  "Route frontend tickets to a different repo",
  "Why wasn't my last task picked up?",
] as const;

export function ChatEmptyState({
  pageChat,
  context,
  paused,
  onPick,
}: {
  pageChat: boolean;
  context: AssistantContext | null;
  paused: boolean;
  onPick: (text: string) => void;
}) {
  const icon = <Sparkles className="size-5 text-primary" aria-hidden="true" />;
  const orchestrator = context?.kind === "orchestrator" || context?.kind === "plan";
  if (pageChat && !orchestrator) {
    return (
      <ConversationEmptyState>
        {icon}
        <p className="text-sm font-semibold text-foreground">
          {context ? `Ask about ${contextLabel(context)}` : "Ask about this page"}
        </p>
        <p className="max-w-[34ch] text-xs text-muted-foreground">
          The assistant reads the run, its logs and the pull request, and proposes tasks or PR
          changes for you to send.
        </p>
      </ConversationEmptyState>
    );
  }
  if (context?.kind === "plan") {
    return (
      <ConversationEmptyState>
        {icon}
        <p className="text-sm font-semibold text-foreground">Ask about this plan</p>
        <p className="max-w-[34ch] text-xs text-muted-foreground">
          Ask how it is going, or describe a change for the assistant to pass on to the supervisor.
        </p>
      </ConversationEmptyState>
    );
  }
  return (
    <ConversationEmptyState>
      {icon}
      <p className="text-sm font-semibold text-foreground">Ask about your workspace</p>
      <p className="max-w-[32ch] text-xs text-muted-foreground">
        The assistant reads your configuration and runs, and proposes changes for you to apply.
      </p>
      <Suggestions className="mt-3">
        {STARTER_PROMPTS.map((prompt) => (
          <Suggestion key={prompt} suggestion={prompt} disabled={paused} onPick={onPick} />
        ))}
      </Suggestions>
    </ConversationEmptyState>
  );
}
