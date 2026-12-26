/**
 * Rows of measures per model, on the Stats view: a table where it fits, else
 * one block per model.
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
import { cn } from "@/lib/utils";

/** One measure of a model: its value, and what it was counted over. */
export interface Measure {
  label: string;
  value: string;
  basis?: string;
}

/** Every row of one list has the same measures in the same order. */
export interface OutcomeRow {
  harness: string;
  /** Absent when unknown. */
  model?: string;
  total: number;
  measures: Measure[];
}

type Unit = "PR" | "task";

export function countOf(count: number, unit: Unit): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

export function modelName(row: { model?: string }): string {
  return row.model ?? "unknown model";
}

function rowId({ harness, model }: OutcomeRow): string {
  return JSON.stringify([harness, model]);
}

function Basis({ children }: { children: string | undefined }) {
  return children ? <div className="text-xs text-subtle-foreground">{children}</div> : null;
}

function OutcomeTable({ rows, unit }: { rows: OutcomeRow[]; unit: Unit }) {
  const num = "px-3 text-right tabular-nums";
  const cell = `${num} align-top`;
  const [first] = rows;
  if (!first) return null;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Model</TableHead>
          <TableHead className={num}>{unit === "PR" ? "PRs" : "Tasks"}</TableHead>
          {first.measures.map(({ label }) => (
            <TableHead key={label} className={num}>
              {label}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={rowId(row)}>
            <TableCell className="align-top whitespace-normal [overflow-wrap:anywhere]">
              <div className="font-medium">{modelName(row)}</div>
              <Basis>{row.harness}</Basis>
            </TableCell>
            <TableCell className={cell}>{row.total}</TableCell>
            {row.measures.map(({ label, value, basis }) => (
              <TableCell key={label} className={cell}>
                <div>{value}</div>
                <Basis>{basis}</Basis>
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function OutcomeList({
  rows,
  unit,
  className,
}: {
  rows: OutcomeRow[];
  unit: Unit;
  className?: string;
}) {
  return (
    <ul className={cn("divide-y divide-border text-[0.8125rem]", className)}>
      {rows.map((row) => (
        <li key={rowId(row)} className="space-y-2 px-4 py-3">
          <div className="flex items-baseline justify-between gap-3">
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-medium">{modelName(row)}</span>{" "}
              <span className="text-xs text-subtle-foreground">{row.harness}</span>
            </div>
            <span className="shrink-0 font-medium tabular-nums">{countOf(row.total, unit)}</span>
          </div>
          <dl className="grid grid-cols-3 gap-x-3 gap-y-2">
            {row.measures.map(({ label, value, basis }) => (
              <Count key={label} label={label}>
                {value}
                <Basis>{basis}</Basis>
              </Count>
            ))}
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** The rows in the form that fits the width of the enclosing `@container`. */
export function OutcomeRows({ rows, unit }: { rows: OutcomeRow[]; unit: Unit }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="hidden @4xl:block">
        <OutcomeTable rows={rows} unit={unit} />
      </div>
      <OutcomeList rows={rows} unit={unit} className="@4xl:hidden" />
    </div>
  );
}
