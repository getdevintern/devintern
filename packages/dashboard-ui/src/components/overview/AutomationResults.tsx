/**
 * What automations added from a pack delivered, below "Worth trying" in the
 * Overview's Advisor section: one line each, counts only. Dismiss and Reopen
 * need `act`.
 */

import { PANEL } from "@/components/overview/OverviewPanel";
import { Button } from "@/components/ui/button";
import { useAccessGate } from "@/lib/access";
import type { AutomationResult } from "@/lib/api-advisor";
import { isDemoMode } from "@/lib/demo";
import { automationHash } from "@/lib/routes";
import { cn, formatTime } from "@/lib/utils";

/** `2 December`; a year is never needed, as only recent installs are listed. */
const formatDay = (epochMs: number) =>
  new Date(epochMs).toLocaleDateString("en-GB", { day: "numeric", month: "long" });

/** The results of one status; nothing at all when there are none. */
export function AutomationResults({
  results,
  busy,
  onDismiss,
  onReopen,
}: {
  results: readonly AutomationResult[];
  busy: boolean;
  onDismiss: (result: AutomationResult) => void;
  onReopen: (result: AutomationResult) => void;
}) {
  const canChange = useAccessGate("act").allowed && !isDemoMode();
  if (results.length === 0) return null;
  return (
    <section aria-labelledby="ov-results-title" className="grid min-w-0 gap-2 pt-2">
      <h3 id="ov-results-title" className="text-[0.8125rem] font-semibold">
        Results of added automations
      </h3>
      <ul className={cn(PANEL, "divide-y divide-border")}>
        {results.map((result) => {
          const { key, status, automationId, title, detail, addedAt, dismissedReason } = result;
          const open = status === "open";
          return (
            <li
              key={key}
              className="flex min-w-0 items-center justify-between gap-3 px-4 py-2"
              data-result-key={key}
            >
              <div className="grid min-w-0 gap-1 text-xs [overflow-wrap:anywhere] text-muted-foreground">
                <p>
                  <a className="ref-link" href={automationHash(automationId)}>
                    {title}
                  </a>
                  : {detail}, since{" "}
                  <time dateTime={new Date(addedAt).toISOString()} title={formatTime(addedAt)}>
                    {formatDay(addedAt)}
                  </time>
                </p>
                {dismissedReason ? <p>Dismissed: {dismissedReason}</p> : null}
              </div>
              {canChange ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="shrink-0"
                  disabled={busy}
                  aria-label={`${open ? "Dismiss" : "Reopen"}: ${title}`}
                  onClick={() => (open ? onDismiss : onReopen)(result)}
                >
                  {open ? "Dismiss" : "Reopen"}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
