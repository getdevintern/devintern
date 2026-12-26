/**
 * The Automations page before anything is scheduled: the bundled packs, the
 * ones the advisor found evidence for first, each added through the same dialog.
 */

import type { ReactNode } from "react";
import { FlaskConical, Plus } from "lucide-react";

import type { PackTarget } from "@/components/AddPackDialog";
import { PANEL } from "@/components/overview/OverviewPanel";
import { EmptyState } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { useAccessGate } from "@/lib/access";
import { usePoll } from "@/lib/api";
import {
  ADVISOR_CHANGED_EVENT,
  ADVISOR_POLL_MS,
  ADVISOR_URL,
  addPackAction,
} from "@/lib/api-advisor";
import type { AdvisorOpportunity, AdvisorResponse } from "@/lib/api-advisor";
import { AUTOMATION_PACKS_URL } from "@/lib/api-automation-packs";
import type { AutomationPack, AutomationPacksResponse } from "@/lib/api-automation-packs";
import { isDemoMode } from "@/lib/demo";
import { DOCS_URL } from "@/lib/feedback-links";
import { cn } from "@/lib/utils";
import { humanizeSchedule } from "@/views/automation-schedule";

/** DOM id of the list's container, focused when a dialog closes over a removed button. */
export const AUTOMATION_PACKS_ID = "automation-packs";

/** The bundled packs change only with the installed version. */
const PACKS_POLL_MS = 300_000;

function WriteYourOwn() {
  return (
    <p className="text-sm text-muted-foreground">
      Need something else?{" "}
      <a className="ref-link" href={`${DOCS_URL}/automations`} target="_blank" rel="noreferrer">
        Write your own automation
      </a>
      .
    </p>
  );
}

function PackRow({
  title,
  detail,
  pack,
  repo,
  canAdd,
  onAdd,
}: {
  title: string;
  /** Evidence line of a suggested pack. */
  detail?: string;
  pack: AutomationPack;
  repo?: string;
  /** Whether there is a repository to add it to. */
  canAdd: boolean;
  onAdd: (target: PackTarget) => void;
}) {
  const admin = useAccessGate("admin");
  const mayTry = useAccessGate("act").allowed;
  const open = () => onAdd({ packId: pack.id, ...(repo ? { repo } : {}) });
  return (
    <li
      className="flex min-w-0 flex-col items-start gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
      data-pack={repo ? `${pack.id}:${repo}` : pack.id}
    >
      <div className="grid min-w-0 gap-1">
        <h3 className="text-[0.8125rem] font-medium [overflow-wrap:anywhere]">{title}</h3>
        {detail ? (
          <p className="max-w-[72ch] text-xs [overflow-wrap:anywhere] text-foreground">{detail}</p>
        ) : null}
        <p className="max-w-[72ch] text-xs text-muted-foreground">{pack.description}</p>
        <p className="text-xs text-subtle-foreground">
          {humanizeSchedule(pack.schedule) ?? pack.schedule}
          {pack.openPr ? " · opens pull requests" : ""}
        </p>
      </div>
      {isDemoMode() ? null : (
        <div className="flex shrink-0 flex-wrap gap-1.5">
          {/* With `admin`, the dialog behind Add automation offers the trial. */}
          {mayTry && !admin.allowed ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-sm:h-9"
              disabled={!canAdd}
              aria-label={`Try it once: ${title}`}
              onClick={open}
            >
              <FlaskConical aria-hidden="true" />
              Try it once
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-sm:h-9"
            disabled={!canAdd || !admin.allowed}
            title={admin.hint}
            aria-label={`Add automation: ${title}`}
            onClick={open}
          >
            <Plus aria-hidden="true" />
            Add automation
          </Button>
        </div>
      )}
    </li>
  );
}

function PackGroup({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid min-w-0 gap-2">
      <h2 id={id} className="section-title">
        {title}
      </h2>
      <ul className={cn(PANEL, "divide-y divide-border")}>{children}</ul>
    </section>
  );
}

interface Suggestion {
  opportunity: AdvisorOpportunity;
  pack: AutomationPack;
}

function suggestionsOf(
  packs: readonly AutomationPack[],
  opportunities: readonly AdvisorOpportunity[],
): Suggestion[] {
  return opportunities.flatMap((opportunity) => {
    const pack = packs.find(({ id }) => id === addPackAction(opportunity)?.packId);
    return opportunity.status === "open" && pack ? [{ opportunity, pack }] : [];
  });
}

/** What the page says above the packs; without a repository nothing can be added. */
function Intro({ repos }: { repos: AutomationPacksResponse["repos"] }) {
  const problem =
    repos === null
      ? "workspace.toml cannot be read, so nothing can be added. The Workspace page shows why."
      : repos.length === 0
        ? "The worker has no repository yet. Run devintern worker add-repo in a checkout first."
        : null;
  return (
    <div className="grid gap-1">
      <p className="text-sm font-semibold">No scheduled jobs yet</p>
      <p className="max-w-[72ch] text-sm text-muted-foreground">
        {problem ??
          "Start with a ready-made automation. You see its prompt and choose its schedule before anything is added."}
      </p>
    </div>
  );
}

export function AutomationPackList({ onAdd }: { onAdd: (target: PackTarget) => void }) {
  const { data, error } = usePoll<AutomationPacksResponse>(AUTOMATION_PACKS_URL, PACKS_POLL_MS);
  // A failing advisor only costs the order.
  const advisor = usePoll<AdvisorResponse>(ADVISOR_URL, ADVISOR_POLL_MS, {
    refreshOn: ADVISOR_CHANGED_EVENT,
  });
  if (!data && error) {
    return (
      <EmptyState
        title="No scheduled jobs yet"
        body={`The ready-made automations could not be loaded: ${error}`}
        action={<WriteYourOwn />}
      />
    );
  }
  // Wait for the advisor too, so rows do not move under the pointer.
  if (!data || (!advisor.data && !advisor.error)) {
    return <div className="skeleton h-64 w-full" role="status" aria-label="Loading automations" />;
  }
  const suggestions = suggestionsOf(data.packs, advisor.data?.opportunities ?? []);
  const rest = data.packs.filter(({ id }) => !suggestions.some(({ pack }) => pack.id === id));
  const canAdd = (data.repos?.length ?? 0) > 0;
  return (
    <div className="grid min-w-0 gap-6" data-slot="automation-packs">
      <Intro repos={data.repos} />
      {suggestions.length > 0 ? (
        <PackGroup id="packs-suggested" title="Suggested for your repositories">
          {suggestions.map(({ opportunity, pack }) => (
            <PackRow
              key={opportunity.key}
              title={opportunity.title}
              detail={opportunity.detail}
              pack={pack}
              repo={opportunity.repo}
              canAdd={canAdd}
              onAdd={onAdd}
            />
          ))}
        </PackGroup>
      ) : null}
      {rest.length > 0 ? (
        <PackGroup
          id="packs-rest"
          title={suggestions.length > 0 ? "More ready-made automations" : "Ready-made automations"}
        >
          {rest.map((pack) => (
            <PackRow key={pack.id} title={pack.name} pack={pack} canAdd={canAdd} onAdd={onAdd} />
          ))}
        </PackGroup>
      ) : null}
      <WriteYourOwn />
    </div>
  );
}
