/**
 * `max_open_prs` as people see it: open pull requests per limited repository
 * (`worker status`, `GET /api/worker`), the queue rows of held tickets
 * (`worker queue`, `GET /api/queue`), and the doctor warning for repositories
 * whose limit cannot be enforced. Read from `workspace.toml` and the queue DB,
 * so it works without a live worker.
 */

import { existsSync, statSync } from "fs";

import { readOpenPrHolds } from "../state/open-pr-holds";
import type { HeldTicket } from "../state/open-pr-holds";
import { WorkerState } from "../state/worker-state";
import { loadWorkerWorkspaceConfig } from "../workspace/config";
import { repoMaxOpenPrs } from "../workspace/config-open-pr-limit";
import type { WorkspaceConfig } from "../workspace/config-types";
import { isPrOfTarget, openPrScope } from "../workspace/open-pr-target";
import { workspaceConfigPath } from "../workspace/paths";
import { isAutomationsOnly } from "../workspace/worker-mode";
import type { QueuedWorkItem } from "./queued-work";
import type { ReadinessCheck } from "./readiness";

/** One repository with a limit. */
export interface OpenPrLimitStatus {
  repo: string;
  limit: number;
  /** Open DevIntern pull requests there. */
  open: number;
  /** Started runs that may still open one, while the worker holds work here. */
  pending?: number;
  /** Whether new work waits. */
  holding: boolean;
  /** Why the limit is not enforced here; absent when it is. */
  notEnforced?: string;
}

let cachedConfig: { key: string; config: WorkspaceConfig } | null = null;

/** `workspace.toml`, re-parsed only when the file changes. */
function readConfig(workspaceDir: string): WorkspaceConfig | undefined {
  const path = workspaceConfigPath(workspaceDir);
  if (!existsSync(path)) return undefined;
  const stat = statSync(path);
  const key = `${path}:${stat.mtimeMs}:${stat.size}`;
  if (cachedConfig?.key !== key) cachedConfig = { key, config: loadWorkerWorkspaceConfig(path) };
  return cachedConfig.config;
}

/** Repositories with a limit; empty when none has one or nothing is readable. */
export function readOpenPrLimitStatus(workspaceDir: string, dbPath: string): OpenPrLimitStatus[] {
  let state: WorkerState | undefined;
  try {
    const config = readConfig(workspaceDir);
    const limited = (config?.repos ?? []).flatMap((repo) => {
      const limit = repoMaxOpenPrs(config!, repo);
      return limit === undefined ? [] : [{ repo, limit }];
    });
    if (limited.length === 0) return [];
    const { repos: held } = readOpenPrHolds(dbPath);
    if (existsSync(dbPath)) state = new WorkerState(dbPath, { readonly: true });
    const prs = state?.listOpenAgentChangeRequests() ?? [];
    return limited.map(({ repo, limit }) => {
      const scope = openPrScope(config!, repo, workspaceDir);
      if (!("target" in scope)) {
        return { repo: repo.name, limit, open: 0, holding: false, notEnforced: scope.ignored };
      }
      const open = prs.filter((pr) => isPrOfTarget(pr, scope.target)).length;
      const pending = held[repo.name]?.pending ?? 0;
      return {
        repo: repo.name,
        limit,
        open,
        ...(pending > 0 ? { pending } : {}),
        holding: open + pending >= limit,
      };
    });
  } catch {
    return [];
  } finally {
    state?.close();
  }
}

/** `{ openPrLimits }` for `GET /api/worker` when a repository has a limit, else `{}`. */
export function withOpenPrLimits(
  workspaceDir: string,
  dbPath: string,
): { openPrLimits?: OpenPrLimitStatus[] } {
  const openPrLimits = readOpenPrLimitStatus(workspaceDir, dbPath);
  return openPrLimits.length > 0 ? { openPrLimits } : {};
}

/** `Open pull requests:` line of `worker status`; none without a limit. */
export function openPrLimitLines(limits: readonly OpenPrLimitStatus[] | undefined): string[] {
  if (!limits?.length) return [];
  const parts = limits.map(({ repo, limit, open, pending, holding, notEnforced }) => {
    if (notEnforced !== undefined) return `${repo} limit ${limit} not enforced (${notEnforced})`;
    const started = pending ? ` + ${pending} started` : "";
    return `${repo} ${open}/${limit}${started}${holding ? " (holding new work)" : ""}`;
  });
  return [`Open pull requests: ${parts.join(", ")}`];
}

function heldTicketToQueuedItem(ticket: HeldTicket): QueuedWorkItem {
  return {
    id: `tracker:${ticket.team ?? ""}:${ticket.taskKey}`,
    kind: "tracker",
    title: ticket.taskKey,
    taskKey: ticket.taskKey,
    repo: ticket.repo,
    actor: ticket.source,
    createdAt: ticket.since,
    ...(ticket.tracker ? { tracker: ticket.tracker } : {}),
    ...(ticket.team ? { team: ticket.team } : {}),
  };
}

/**
 * Add the tickets held by `max_open_prs`. A ticket already listed (it waited
 * for a blocker or a usage limit before) gains the reason instead of a row.
 *
 * @returns The items, and how many rows were added
 */
export function withOpenPrHolds(
  items: QueuedWorkItem[],
  tickets: readonly HeldTicket[],
): { items: QueuedWorkItem[]; added: number } {
  const listed = [...items];
  let added = 0;
  for (const ticket of tickets) {
    const index = listed.findIndex(
      (item) =>
        (item.kind === "tracker" || item.kind === "usage-limit") &&
        item.taskKey === ticket.taskKey &&
        item.team === ticket.team,
    );
    const held: QueuedWorkItem = {
      ...(listed[index] ?? heldTicketToQueuedItem(ticket)),
      waitingOn: "open-pr-limit",
      blockReason: ticket.reason,
    };
    if (index >= 0) listed[index] = held;
    else {
      listed.push(held);
      added++;
    }
  }
  return { items: listed, added };
}

/** `worker queue` section naming why each ticket is held (blank line first). */
export function openPrHoldLines(items: readonly QueuedWorkItem[]): string[] {
  const held = items.filter((item) => item.waitingOn === "open-pr-limit");
  if (held.length === 0) return [];
  const width = (values: string[]): number => Math.max(...values.map((value) => value.length));
  const keys = held.map((item) => item.taskKey ?? "-");
  const repos = held.map((item) => item.repo ?? "-");
  return [
    "",
    "Held by the open pull request limit:",
    ...held.map(
      (item, index) =>
        `  ${keys[index]!.padEnd(width(keys))}   ${repos[index]!.padEnd(width(repos))}   ${item.blockReason ?? ""}`,
    ),
  ];
}

/** Doctor warning for repositories whose `max_open_prs` is ignored; none otherwise. */
export function openPrLimitChecks(config: WorkspaceConfig, workspaceDir: string): ReadinessCheck[] {
  // No tracker work and no PRs in this mode, so there is nothing to hold.
  if (isAutomationsOnly(config)) return [];
  let items: string[];
  try {
    items = config.repos.flatMap((repo) => {
      if (repoMaxOpenPrs(config, repo) === undefined) return [];
      const scope = openPrScope(config, repo, workspaceDir);
      return "ignored" in scope ? [`${repo.name}: ${scope.ignored}`] : [];
    });
  } catch {
    // An unreadable env_file is reported by the workspace config check.
    return [];
  }
  if (items.length === 0) return [];
  return [
    {
      id: "open-pr-limit",
      label: "Open pull request limit",
      status: "warn",
      detail: "max_open_prs is not enforced for every repository; new work there is not held",
      items,
      hint: "Set max_open_prs = 0 on these [[repos]] entries, or fix the reason shown",
    },
  ];
}
