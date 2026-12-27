/**
 * "Worth trying" in the Overview's Advisor section: automations, connections
 * and worker features a repository could gain from. They are not problems, so
 * they have no severity and no warning color. Dismiss and Reopen need `act`,
 * Add automation and Enable need `admin`, and Discuss opens a workspace chat,
 * which needs `admin` too.
 */

import { MessageSquare, Plus, Power } from "lucide-react";

import { PANEL } from "@/components/overview/OverviewPanel";
import { Button } from "@/components/ui/button";
import { opportunityQuote } from "@/lib/advisor-discuss";
import { useAccessGate } from "@/lib/access";
import { addPackAction, opportunityRepos } from "@/lib/api-advisor";
import type { AdvisorOpportunity } from "@/lib/api-advisor";
import { openAssistant } from "@/lib/assistant-bus";
import { isDemoMode } from "@/lib/demo";
import { DOCS_ORIGIN } from "@/lib/feedback-links";
import { cn } from "@/lib/utils";

const HEADINGS = {
  open: "Worth trying",
  dismissed: "Dismissed suggestions",
  resolved: "Resolved suggestions",
};

interface OpportunityActions {
  busy: boolean;
  onAdd: (opportunity: AdvisorOpportunity) => void;
  onEnable: (opportunity: AdvisorOpportunity) => void;
  onDismiss: (opportunity: AdvisorOpportunity) => void;
  onReopen: (opportunity: AdvisorOpportunity) => void;
}

function OpportunityButtons({
  opportunity,
  busy,
  onAdd,
  onEnable,
  onDismiss,
  onReopen,
}: OpportunityActions & { opportunity: AdvisorOpportunity }) {
  const admin = useAccessGate("admin").allowed;
  const canChange = useAccessGate("act").allowed && !isDemoMode();
  const { title, status } = opportunity;
  const open = status === "open";
  const canChangeConfig = open && admin && !isDemoMode();
  const canAdd = canChangeConfig && addPackAction(opportunity) !== null;
  const canEnable = canChangeConfig && opportunity.action.kind === "config_change";
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5 empty:hidden">
      {canAdd ? (
        <Button
          type="button"
          size="sm"
          aria-label={`Add automation: ${title}`}
          onClick={() => onAdd(opportunity)}
        >
          <Plus aria-hidden="true" />
          Add automation
        </Button>
      ) : null}
      {canEnable ? (
        <Button
          type="button"
          size="sm"
          aria-label={`Enable: ${title}`}
          onClick={() => onEnable(opportunity)}
        >
          <Power aria-hidden="true" />
          Enable
        </Button>
      ) : null}
      {admin ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={`Discuss: ${title}`}
          onClick={() => openAssistant({ kind: "workspace", draft: opportunityQuote(opportunity) })}
        >
          <MessageSquare aria-hidden="true" />
          Discuss
        </Button>
      ) : null}
      {canChange && status !== "resolved" ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          aria-label={`${open ? "Dismiss" : "Reopen"}: ${title}`}
          onClick={() => (open ? onDismiss : onReopen)(opportunity)}
        >
          {open ? "Dismiss" : "Reopen"}
        </Button>
      ) : null}
    </div>
  );
}

function OpportunityRow({
  opportunity,
  ...actions
}: OpportunityActions & { opportunity: AdvisorOpportunity }) {
  const { key, title, detail, status, requires = [], docsPath, dismissedReason } = opportunity;
  return (
    <li className="grid min-w-0 gap-1.5 px-4 py-3" data-opportunity-key={key}>
      <h4 className="min-w-0 text-[0.8125rem] font-medium [overflow-wrap:anywhere]">{title}</h4>
      <p className="max-w-[72ch] text-xs [overflow-wrap:anywhere] text-muted-foreground">
        {detail}
      </p>
      {status === "open" && requires.length > 0 ? (
        <p className="max-w-[72ch] text-xs [overflow-wrap:anywhere] text-muted-foreground">
          Needs {requires.join(", ")}
        </p>
      ) : null}
      {dismissedReason ? (
        <p className="max-w-[72ch] text-xs [overflow-wrap:anywhere] text-muted-foreground">
          Dismissed: {dismissedReason}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs [overflow-wrap:anywhere] text-subtle-foreground">
        <span>{opportunityRepos(opportunity).join(", ")}</span>
        {docsPath ? (
          <a
            className="ref-link"
            href={`${DOCS_ORIGIN}${docsPath}`}
            target="_blank"
            rel="noreferrer"
            aria-label={`Guide: ${title}`}
          >
            Guide
          </a>
        ) : null}
      </div>
      <OpportunityButtons opportunity={opportunity} {...actions} />
    </li>
  );
}

/** The opportunities of one status; nothing at all when there are none. */
export function Opportunities({
  opportunities,
  status,
  more,
  ...actions
}: OpportunityActions & {
  opportunities: readonly AdvisorOpportunity[];
  status: AdvisorOpportunity["status"];
  /** Open ones the server left out. */
  more: number;
}) {
  if (opportunities.length === 0) return null;
  return (
    <section aria-labelledby="ov-opportunities-title" className="grid min-w-0 gap-2 pt-2">
      <h3 id="ov-opportunities-title" className="text-[0.8125rem] font-semibold">
        {HEADINGS[status]}
      </h3>
      <ul className={cn(PANEL, "divide-y divide-border")}>
        {opportunities.map((opportunity) => (
          <OpportunityRow key={opportunity.key} opportunity={opportunity} {...actions} />
        ))}
      </ul>
      {status === "open" && more > 0 ? (
        <p className="text-xs text-subtle-foreground">
          {more} more. Add or dismiss one of these to see the next.
        </p>
      ) : null}
    </section>
  );
}
