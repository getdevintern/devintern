import { Badge } from "@/components/ui/badge";
import type { OverviewCapacity, OverviewRepoCapacity } from "@/lib/api-overview";
import { cn } from "@/lib/utils";
import { capacityExtras } from "@/components/overview/overview-model";
import { PANEL, Section, Meter, CapacityBadge } from "@/components/overview/OverviewPanel";

/** Jobs running on top of the "used / limit" count, in plain text: not a warning. */
function CapacityExtras({ repo }: { repo: OverviewRepoCapacity }) {
  const extras = capacityExtras(repo);
  if (!extras) return null;
  return (
    <span
      className="shrink-0 text-xs text-muted-foreground tabular-nums"
      title="Not counted against the per-repo limit"
    >
      {extras}
    </span>
  );
}

export function RepoSection({
  capacity,
  stalled,
  configOk,
}: {
  capacity: OverviewCapacity;
  stalled: boolean;
  configOk: boolean;
}) {
  if (capacity.perRepo.length === 0 && capacity.unattributed === 0) return null;
  const perRepoMax = capacity.perRepo[0]?.maxConcurrency ?? null;
  const busy = capacity.perRepo.filter((repo) => repo.running > 0);
  const idle = capacity.perRepo.filter((repo) => repo.running === 0);
  return (
    <Section
      id="ov-repos"
      title="By repository"
      meta={perRepoMax !== null ? `up to ${perRepoMax} runs per repo` : undefined}
    >
      <ul className={cn(PANEL, "@container divide-y divide-border")}>
        {busy.map((repo) => (
          <li
            key={repo.repo}
            // Narrow panel: the meter moves to its own line so the name keeps its width.
            // At any width, badges wrap under a name too long to share the line with them.
            className="grid min-h-11 grid-cols-[minmax(0,1fr)_minmax(5rem,11rem)_3rem] items-center gap-4 px-4 py-2 text-[0.8125rem] @max-lg:grid-cols-[minmax(0,1fr)_3rem] @max-lg:gap-y-1.5"
          >
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="truncate font-medium text-foreground" title={repo.repo}>
                {repo.repo}
              </span>
              {!repo.configured && configOk ? (
                <span title="Runs recorded this repo, but it is not declared in workspace.toml">
                  <Badge variant="outline">not in workspace</Badge>
                </span>
              ) : null}
              {stalled ? null : (
                <CapacityBadge
                  running={repo.budgetRuns}
                  max={repo.maxConcurrency}
                  over={repo.overCapacity}
                />
              )}
              {repo.maxConcurrency !== null ? <CapacityExtras repo={repo} /> : null}
            </span>
            {repo.maxConcurrency !== null ? (
              <div className="@max-lg:col-span-full @max-lg:row-start-2">
                <Meter
                  running={repo.budgetRuns}
                  max={repo.maxConcurrency}
                  over={repo.overCapacity}
                  label={`${repo.repo} capacity`}
                  size="sm"
                  stalled={stalled}
                />
              </div>
            ) : (
              <span className="@max-lg:hidden" />
            )}
            <span className="text-right font-semibold text-foreground tabular-nums">
              {repo.maxConcurrency !== null ? repo.budgetRuns : repo.running}
              {repo.maxConcurrency !== null ? (
                <span className="font-normal text-subtle-foreground"> / {repo.maxConcurrency}</span>
              ) : null}
            </span>
          </li>
        ))}
        {capacity.unattributed > 0 ? (
          <li className="flex min-h-11 items-center justify-between gap-4 px-4 py-2 text-[0.8125rem]">
            <span className="text-muted-foreground">No repository recorded</span>
            <span className="font-semibold text-foreground tabular-nums">
              {capacity.unattributed}
            </span>
          </li>
        ) : null}
        {idle.length > 0 ? (
          <li className="flex min-h-11 items-center gap-3 px-4 py-2 text-[0.8125rem]">
            <span className="shrink-0 text-muted-foreground">
              {busy.length > 0 ? `${idle.length} more` : idle.length}{" "}
              {idle.length === 1 ? "repo" : "repos"} idle
            </span>
            <span
              className="min-w-0 truncate text-subtle-foreground"
              title={idle.map((repo) => repo.repo).join(", ")}
            >
              {idle.map((repo) => repo.repo).join(", ")}
            </span>
          </li>
        ) : null}
      </ul>
    </Section>
  );
}

/* ---------- Harness chain ---------- */
