/**
 * Agent time and tokens by step, harness, and model, on the Stats view and the
 * run page. Tokens stay per row: harnesses count cached input differently, so a
 * total over them would mean nothing.
 */

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AgentUsageBreakdown, AgentUsageGroup } from "@/lib/api-stats";
import { cn, formatDuration, formatRate } from "@/lib/utils";

/** `ci-fix` → "CI fix", `verify` → "Verify". */
export function stepLabel(step: string): string {
  const words = step.replaceAll("-", " ").replace(/^ci\b/, "CI");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

function Unknown() {
  return <span className="text-subtle-foreground">unknown</span>;
}

export function Tokens({ count }: { count: number | undefined }) {
  if (count === undefined) return <Unknown />;
  return <span title={count.toLocaleString("en-US")}>{compact.format(count)}</span>;
}

/** Says how many calls the row's tokens cover, when some reported none. */
function partialTokens(group: AgentUsageGroup): string | null {
  if (group.callsWithTokens === 0 || group.callsWithTokens === group.calls) return null;
  return `tokens from ${group.callsWithTokens}`;
}

function Approved({ group }: { group: AgentUsageGroup }) {
  if (group.step !== "verify") return null;
  const passes = group.verifyPasses;
  if (!passes) return <Unknown />;
  return (
    <>
      {formatRate(passes.approved / passes.total)}{" "}
      <span className="text-xs text-subtle-foreground">
        {passes.approved} of {passes.total}
      </span>
    </>
  );
}

function groupId(group: AgentUsageGroup): string {
  return JSON.stringify([group.step, group.harness, group.model]);
}

function UsageTable({ groups }: { groups: AgentUsageGroup[] }) {
  const num = "px-2 text-right tabular-nums";
  const hasVerify = groups.some((group) => group.step === "verify");
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Step</TableHead>
          <TableHead>Model</TableHead>
          <TableHead className={num}>Calls</TableHead>
          <TableHead className={num}>Time</TableHead>
          <TableHead className={num}>Input</TableHead>
          <TableHead className={num}>Cached input</TableHead>
          <TableHead className={num}>Cache write</TableHead>
          <TableHead className={num}>Output</TableHead>
          {hasVerify ? <TableHead className={num}>Approved</TableHead> : null}
        </TableRow>
      </TableHeader>
      <TableBody>
        {groups.map((group) => (
          <TableRow key={groupId(group)}>
            <TableCell className="font-medium">{stepLabel(group.step)}</TableCell>
            <TableCell className="min-w-24 whitespace-normal [overflow-wrap:anywhere]">
              <div>{group.model ?? <Unknown />}</div>
              <div className="text-xs text-subtle-foreground">{group.harness}</div>
            </TableCell>
            <TableCell className={num}>
              <div>{group.calls}</div>
              {partialTokens(group) ? (
                <div className="text-xs whitespace-normal text-subtle-foreground">
                  {partialTokens(group)}
                </div>
              ) : null}
            </TableCell>
            <TableCell className={num}>{formatDuration(group.durationMs)}</TableCell>
            <TableCell className={num}>
              <Tokens count={group.usage?.inputTokens} />
            </TableCell>
            <TableCell className={num}>
              <Tokens count={group.usage?.cachedInputTokens} />
            </TableCell>
            <TableCell className={num}>
              <Tokens count={group.usage?.cacheWriteTokens} />
            </TableCell>
            <TableCell className={num}>
              <Tokens count={group.usage?.outputTokens} />
            </TableCell>
            {hasVerify ? (
              <TableCell className={num}>
                <Approved group={group} />
              </TableCell>
            ) : null}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function Count({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-subtle-foreground">{label}</dt>
      <dd className="tabular-nums">{children}</dd>
    </div>
  );
}

/** One block per row, for widths where the table would scroll sideways. */
function UsageList({ groups, className }: { groups: AgentUsageGroup[]; className?: string }) {
  return (
    <ul className={cn("divide-y divide-border text-[0.8125rem]", className)}>
      {groups.map((group) => {
        const partial = partialTokens(group);
        return (
          <li key={groupId(group)} className="space-y-2 px-4 py-3">
            <div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="font-medium">{stepLabel(group.step)}</span>
                <span className="font-medium tabular-nums">{formatDuration(group.durationMs)}</span>
              </div>
              <div className="flex items-baseline justify-between gap-3 text-xs text-subtle-foreground">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {group.model ?? "unknown model"} · {group.harness}
                </span>
                <span className="shrink-0 text-right tabular-nums">
                  {group.calls} {group.calls === 1 ? "call" : "calls"}
                  {partial ? `, ${partial}` : null}
                </span>
              </div>
            </div>
            <dl className="grid grid-cols-3 gap-x-3 gap-y-2 @lg:grid-cols-5">
              <Count label="Input">
                <Tokens count={group.usage?.inputTokens} />
              </Count>
              <Count label="Cached input">
                <Tokens count={group.usage?.cachedInputTokens} />
              </Count>
              <Count label="Cache write">
                <Tokens count={group.usage?.cacheWriteTokens} />
              </Count>
              <Count label="Output">
                <Tokens count={group.usage?.outputTokens} />
              </Count>
              {group.step === "verify" ? (
                <Count label="Approved">
                  <Approved group={group} />
                </Count>
              ) : null}
            </dl>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The breakdown as a page section. Renders nothing for a worker that does not
 * send it.
 *
 * @param empty - Shown when no agent call is recorded
 * @param heading - Heading level that fits the page
 */
export function AgentUsageSection({
  usage,
  empty,
  heading: Heading = "h2",
}: {
  usage: AgentUsageBreakdown | undefined;
  empty: string;
  heading?: "h2" | "h3";
}) {
  if (!usage) return null;
  return (
    <section data-slot="agent-usage" className="@container min-w-0">
      <Heading className="section-title">Agent time and tokens</Heading>
      <p className="subtle-text mt-1 text-xs">
        {usage.calls === 0
          ? empty
          : `Tokens reported for ${usage.callsWithTokens} of ${usage.calls} ${usage.calls === 1 ? "call" : "calls"}. Harnesses count cached input differently, so compare tokens within one harness.`}
      </p>
      {usage.calls > 0 ? (
        <div className="mt-2 overflow-hidden rounded-lg border border-border bg-card">
          <div className="hidden @min-[50rem]:block">
            <UsageTable groups={usage.groups} />
          </div>
          <UsageList groups={usage.groups} className="@min-[50rem]:hidden" />
        </div>
      ) : null}
    </section>
  );
}
