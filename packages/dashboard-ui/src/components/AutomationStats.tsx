/**
 * What each automation did in the stats window, on the Stats view: a table
 * where it fits, else one block per automation. Plain counts, never a verdict.
 */

import { Count } from "@/components/AgentUsage";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AutomationStats } from "@/lib/api-stats";
import { runsHash } from "@/lib/routes";
import { formatSpan } from "@/lib/utils";

/** Links to the run search, which also finds the runs of an automation removed from the config. */
function AutomationLink({ id }: { id: string }) {
  return (
    <a
      href={runsHash({ search: id })}
      className="font-medium [overflow-wrap:anywhere] underline-offset-2 hover:underline focus-visible:underline"
    >
      {id}
    </a>
  );
}

function Detail({ children }: { children: React.ReactNode }) {
  return <div className="text-xs text-subtle-foreground">{children}</div>;
}

function Runs({ row }: { row: AutomationStats }) {
  const notes = [
    ...(row.failed > 0 ? [`${row.failed} failed`] : []),
    ...(row.escalated > 0 ? [`${row.escalated} escalated`] : []),
  ];
  return (
    <>
      <div>{row.runs}</div>
      {notes.length > 0 ? <Detail>{notes.join(" · ")}</Detail> : null}
    </>
  );
}

function Prs({ row }: { row: AutomationStats }) {
  return (
    <>
      <div>{row.prs}</div>
      {row.prs > 0 ? <Detail>{row.mergedPrs} merged</Detail> : null}
    </>
  );
}

function AutomationTable({ rows }: { rows: AutomationStats[] }) {
  const num = "text-right tabular-nums";
  const cell = `${num} align-top`;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Automation</TableHead>
          <TableHead className={num}>Runs</TableHead>
          <TableHead className={num}>PRs</TableHead>
          <TableHead className={num}>Tasks started</TableHead>
          <TableHead className={num}>Run time</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id}>
            <TableCell className="align-top whitespace-normal">
              <AutomationLink id={row.id} />
            </TableCell>
            <TableCell className={cell}>
              <Runs row={row} />
            </TableCell>
            <TableCell className={cell}>
              <Prs row={row} />
            </TableCell>
            <TableCell className={cell}>{row.tasks}</TableCell>
            <TableCell className={cell}>{formatSpan(row.runMs)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function AutomationList({ rows }: { rows: AutomationStats[] }) {
  return (
    <ul className="divide-y divide-border text-[0.8125rem]">
      {rows.map((row) => (
        <li key={row.id} className="space-y-2 px-4 py-3">
          <div>
            <AutomationLink id={row.id} />
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
            <Count label="Runs">
              <Runs row={row} />
            </Count>
            <Count label="PRs">
              <Prs row={row} />
            </Count>
            <Count label="Tasks started">{row.tasks}</Count>
            <Count label="Run time">{formatSpan(row.runMs)}</Count>
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** The section. Renders nothing without automation runs, or for a worker that does not send them. */
export function AutomationStatsSection({ rows }: { rows: AutomationStats[] | undefined }) {
  if (!rows || rows.length === 0) return null;
  return (
    <section data-slot="automation-stats" className="@container min-w-0">
      <h2 className="section-title">By automation</h2>
      <p className="subtle-text mt-1 text-xs">
        Longest total run time first. Some automations deliver tasks or reports instead of PRs.
      </p>
      <div className="mt-2 overflow-hidden rounded-lg border border-border bg-card">
        <div className="hidden @2xl:block">
          <AutomationTable rows={rows} />
        </div>
        <div className="@2xl:hidden">
          <AutomationList rows={rows} />
        </div>
      </div>
    </section>
  );
}
