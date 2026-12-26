/** The bundled automation packs, and adding one (see `dashboard-automation-packs.ts` in `packages/code`). */

import { ADVISOR_CHANGED_EVENT } from "./api-advisor";

export const AUTOMATION_PACKS_URL = "/api/automation-packs";

export interface AutomationPack {
  id: string;
  name: string;
  description: string;
  /** Cron expression or interval, in the worker host's time zone. */
  schedule: string;
  openPr: boolean;
  prompt: string;
}

/** A repository a pack can be added to. */
export interface PackRepo {
  name: string;
  /** What the worker host needs for the packs to work there. */
  requires?: string[];
}

/** `GET /api/automation-packs` body. */
export interface AutomationPacksResponse {
  packs: AutomationPack[];
  /** null when `workspace.toml` cannot be read. */
  repos: PackRepo[] | null;
  /** Why this dashboard cannot start a trial; absent when it can. */
  trialsUnavailable?: string;
}

/** What a trial tried, ready to be added (`addPack` of its run detail). */
export interface TriedPack {
  packId: string;
  repo: string;
  schedule: string;
}

/** `GET /api/automation-packs/next-run` body. */
export interface NextRun {
  nextRunAt: number;
  /** The worker host's zone, which schedules use. */
  timeZone: string;
}

/** `POST /api/automations` body on success. */
export interface AddedAutomation {
  automationId: string;
  repo: string;
  nextRunAt: number;
  /** `applied` once the running worker serves the new automation. */
  reload: string;
  message: string;
}

export type ApiResult<T> = { ok: true; body: T } | { ok: false; error: string; unanswered?: true };

/** Fetch JSON; a failure is a result with the server's message, `unanswered` when no response came. */
export async function request<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const response = await fetch(url, init);
    const body: unknown = await response.json().catch(() => null);
    if (response.ok && body !== null) return { ok: true, body: body as T };
    const error =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : `HTTP ${response.status}`;
    return { ok: false, error };
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, error, unanswered: true };
  }
}

export const fetchAutomationPacks = () => request<AutomationPacksResponse>(AUTOMATION_PACKS_URL);

/** When the worker would first run `schedule`, or why it is invalid. */
export const fetchNextRun = (schedule: string) =>
  request<NextRun>(`${AUTOMATION_PACKS_URL}/next-run?schedule=${encodeURIComponent(schedule)}`);

/** Add a pack to a repository (`admin`); the lists that show it reload at once. */
export async function addAutomationPack(input: {
  packId: string;
  repo: string;
  schedule: string;
}): Promise<ApiResult<AddedAutomation>> {
  const result = await request<AddedAutomation>("/api/automations", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (result.ok) window.dispatchEvent(new CustomEvent(ADVISOR_CHANGED_EVENT));
  return result;
}
