import { Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { openAssistant } from "@/lib/assistant-bus";

import { usePlanAssistant } from "./use-plan-assistant";

/** Opens a new assistant chat with this plan as its page context. */
export function AskAboutPlan({ planId, title }: { planId: string; title: string }) {
  const assistant = usePlanAssistant();
  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* Visible text: a disabled button takes no hover, so a tooltip would not show. */}
      {"reason" in assistant ? (
        <span className="text-xs text-muted-foreground">{assistant.reason}</span>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={assistant.state !== "ready"}
        onClick={() =>
          openAssistant({ kind: "workspace", pageContext: { kind: "plan", planId, title } })
        }
      >
        <Sparkles aria-hidden="true" />
        Ask about this plan
      </Button>
    </div>
  );
}
