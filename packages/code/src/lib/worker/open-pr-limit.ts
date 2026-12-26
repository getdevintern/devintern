/**
 * `max_open_prs`: no new work in a repository while enough pull requests
 * created by DevIntern are open there.
 *
 * A repository's usage is its open rows in the `agent_prs` registry plus the
 * runs this worker has admitted that may still open one ("reservations").
 * Reserving is synchronous, so tickets admitted in one tick cannot overshoot.
 * A reservation whose PR is already registered is not counted a second time.
 *
 * Callers decide what is held: tracker tickets, error-monitor fixes, and scheduled
 * `open_pr = true` automations ask first, everything else only reserves. A
 * registry or environment file that cannot be read never holds work.
 */

import { basename } from "path";

import { isMarkdownFilePath, sanitizeMarkdownTaskKey } from "@devintern/task-trackers";

import { OPEN_PR_HOLDS_KEY } from "../state/open-pr-holds";
import type { HeldTicket, OpenPrHolds } from "../state/open-pr-holds";
import type { AgentPr, WorkerState } from "../state/worker-state";
import { isPrOfTarget } from "../workspace/open-pr-target";
import type { OpenPrRule } from "../workspace/open-pr-target";

/** How often held repositories are checked for room while nothing else asks. */
const REFRESH_INTERVAL_MS = 10_000;

/** Task key of an automation run: its task file's timestamp, sanitized. */
const AUTOMATION_TASK_KEY = /^\d{4}-\d{2}-\d{2}t\d{2}-\d{2}-\d{2}-\d{3}z$/;

/** One repository against its limit. */
export interface OpenPrUsage {
  limit: number;
  /** Open PRs in the registry. */
  open: number;
  /** Admitted runs that may still open another PR. */
  pending: number;
}

/** Work that may open a pull request. */
export type OpenPrWork =
  | { kind: "task"; taskKey: string }
  /** The task key of an automation run is only known once its file is written. */
  | { kind: "automation" };

interface Reservation {
  repo: string;
  work: OpenPrWork;
  since: number;
}

/** Whether a repository has no room for work that opens another PR. */
export function isAtOpenPrLimit(usage: OpenPrUsage): boolean {
  return usage.open + usage.pending >= usage.limit;
}

/** `2 of 2 DevIntern pull requests are open (max_open_prs)`. */
export function describeOpenPrUsage({ limit, open, pending }: OpenPrUsage): string {
  const started =
    pending === 0
      ? ""
      : pending === 1
        ? " and 1 started run may open another"
        : ` and ${pending} started runs may open more`;
  return `${open} of ${limit} DevIntern pull requests are open${started} (max_open_prs)`;
}

function normalizeTaskKey(taskKey: string): string {
  // Error-monitor and file-based runs are keyed by their task file, and their
  // PR is recorded under the sanitized file name.
  return isMarkdownFilePath(taskKey)
    ? sanitizeMarkdownTaskKey(basename(taskKey, ".md"))
    : taskKey.toLowerCase();
}

function isPrOfTask(pr: AgentPr, taskKey: string): boolean {
  return pr.taskKey?.toLowerCase() === normalizeTaskKey(taskKey);
}

function isPrOfReservation(pr: AgentPr, { work, since }: Reservation): boolean {
  if (work.kind === "task") return isPrOfTask(pr, work.taskKey);
  return pr.createdAt >= since && AUTOMATION_TASK_KEY.test(pr.taskKey ?? "");
}

const ticketId = (team: string | undefined, taskKey: string): string => `${team ?? ""}:${taskKey}`;

export interface OpenPrLimiterOptions {
  /** The rule a repository is under; `null` for no limit. Read on every check. */
  ruleFor: (repo: string) => OpenPrRule | null;
  workerState: Pick<WorkerState, "listOpenAgentChangeRequests" | "getMeta" | "setMeta">;
  now?: () => number;
}

/** Counts open PRs per repository, reserves room, and records what is held. */
export class OpenPrLimiter {
  private readonly reservations = new Set<Reservation>();
  /** Repositories whose hold was logged, with the reservations counted then. */
  private readonly holding = new Map<string, { pending: number }>();
  private readonly tickets = new Map<string, HeldTicket>();
  /** Repositories that could not be counted last time; warned once until they can. */
  private readonly uncounted = new Set<string>();
  private persisted: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: OpenPrLimiterOptions) {}

  /** Replace what an earlier worker recorded and keep it current. Call with the worker lock held. */
  start(): void {
    if (this.timer) return;
    this.persist();
    this.timer = setInterval(() => this.refresh(), REFRESH_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Why new work must wait in `repo`, or `null` when it may start. A task whose
   * own PR is open there may always start: it updates that PR.
   */
  holdReason(repo: string, work?: OpenPrWork): string | null {
    const current = this.usageOf(repo);
    if (!current) return null;
    this.noteUsage(repo, current.usage);
    if (!isAtOpenPrLimit(current.usage)) return null;
    if (work?.kind === "task" && current.prs.some((pr) => isPrOfTask(pr, work.taskKey))) {
      return null;
    }
    this.startHolding(repo, current.usage);
    return describeOpenPrUsage(current.usage);
  }

  /**
   * Count a started run against `repo` until the returned function is called.
   * Also done without a limit, so one added by a reload sees running work.
   */
  reserve(repo: string, work: OpenPrWork): () => void {
    const reservation: Reservation = { repo, work, since: this.now() };
    this.reservations.add(reservation);
    return () => {
      if (this.reservations.delete(reservation)) this.refresh();
    };
  }

  /** List a ticket as held, keeping when it was first held. */
  holdTicket(ticket: Omit<HeldTicket, "reason" | "since">, reason: string): void {
    const id = ticketId(ticket.team, ticket.taskKey);
    const since = this.tickets.get(id)?.since ?? this.now();
    this.tickets.set(id, { ...ticket, reason: `Waiting for review: ${reason}`, since });
    this.persist();
  }

  /** The ticket started, or something else decides about it now. */
  clearTicket(team: string | undefined, taskKey: string): void {
    if (this.tickets.delete(ticketId(team, taskKey))) this.persist();
  }

  /** Drop a team's held tickets that its poll no longer returns. */
  retainTickets(team: string | undefined, polledKeys: ReadonlySet<string>): void {
    for (const [id, ticket] of this.tickets) {
      if (ticket.team === team && !polledKeys.has(ticket.taskKey)) this.tickets.delete(id);
    }
    this.persist();
  }

  /** Notice freed or raised limits, and bring the recorded holds up to date. */
  refresh(): void {
    for (const repo of this.holding.keys()) {
      const current = this.usageOf(repo);
      if (current) this.noteUsage(repo, current.usage);
    }
    for (const [id, ticket] of this.tickets) {
      const current = this.usageOf(ticket.repo);
      if (!current) continue;
      if (current.prs.some((pr) => isPrOfTask(pr, ticket.taskKey))) {
        // Someone ran it by hand meanwhile.
        this.tickets.delete(id);
        continue;
      }
      const reason = isAtOpenPrLimit(current.usage)
        ? `Waiting for review: ${describeOpenPrUsage(current.usage)}`
        : "Below max_open_prs again: starts when the worker checks it next";
      this.tickets.set(id, { ...ticket, reason });
    }
    this.persist();
  }

  /**
   * `undefined` when the rule or the registry cannot be read; no limit counts
   * as room. Never throws: it runs from a bare timer and outside its callers'
   * error handling.
   */
  private usageOf(repo: string): { usage: OpenPrUsage; prs: AgentPr[] } | undefined {
    let rule: OpenPrRule | null;
    let prs: AgentPr[] = [];
    try {
      // Reads the workspace's and the repository's environment files.
      rule = this.options.ruleFor(repo);
      if (rule) prs = this.openPrsOf(rule);
      this.uncounted.delete(repo);
    } catch (error) {
      if (!this.uncounted.has(repo)) {
        this.uncounted.add(repo);
        console.warn(
          `⚠️  [worker] ${repo}: could not read its settings or count its open pull requests, so max_open_prs holds nothing: ${(error as Error).message}`,
        );
      }
      return undefined;
    }
    if (!rule) return { usage: { limit: Infinity, open: 0, pending: 0 }, prs };
    return {
      usage: { limit: rule.limit, open: prs.length, pending: this.pending(repo, prs) },
      prs,
    };
  }

  private openPrsOf({ target }: OpenPrRule): AgentPr[] {
    return this.options.workerState
      .listOpenAgentChangeRequests()
      .filter((pr) => isPrOfTarget(pr, target));
  }

  /** Reservations of `repo` with no registered PR yet; each PR settles one of them. */
  private pending(repo: string, prs: readonly AgentPr[]): number {
    const unmatched = new Set(prs);
    let pending = 0;
    for (const reservation of this.reservations) {
      if (reservation.repo !== repo) continue;
      const own = [...unmatched].find((pr) => isPrOfReservation(pr, reservation));
      if (own) unmatched.delete(own);
      else pending++;
    }
    return pending;
  }

  private noteUsage(repo: string, usage: OpenPrUsage): void {
    const held = this.holding.get(repo);
    if (!held) return;
    if (isAtOpenPrLimit(usage)) {
      held.pending = usage.pending;
      return;
    }
    this.holding.delete(repo);
    console.log(`▶️  [worker] ${repo}: below max_open_prs again; picking up new tickets`);
    this.persist();
  }

  private startHolding(repo: string, usage: OpenPrUsage): void {
    if (this.holding.has(repo)) return;
    this.holding.set(repo, { pending: usage.pending });
    console.log(
      `⏸️  [worker] ${repo}: ${describeOpenPrUsage(usage)}; ` +
        "new tickets wait until one is merged or closed",
    );
    this.persist();
  }

  private persist(): void {
    const holds: OpenPrHolds = {
      repos: Object.fromEntries(this.holding),
      tickets: [...this.tickets.values()],
    };
    const value = JSON.stringify(holds);
    if (value === this.persisted) return;
    try {
      const { workerState } = this.options;
      const empty = this.holding.size === 0 && this.tickets.size === 0;
      // A worker that never holds anything writes nothing.
      if (!empty || workerState.getMeta(OPEN_PR_HOLDS_KEY) !== null) {
        workerState.setMeta(OPEN_PR_HOLDS_KEY, value);
      }
      this.persisted = value;
    } catch {
      // Display only: the next change or refresh writes it again.
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

let current: OpenPrLimiter | null = null;

/** Register the running worker's limiter (`null` on shutdown and in tests). */
export function setOpenPrLimiter(limiter: OpenPrLimiter | null): void {
  current = limiter;
}

/** The running worker's limiter; `null` outside a worker, where nothing is limited. */
export function getOpenPrLimiter(): OpenPrLimiter | null {
  return current;
}
