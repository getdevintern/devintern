/** Enabling a feature the advisor suggests (see `dashboard-advisor-enable.ts` in `packages/code`). */

import { ADVISOR_CHANGED_EVENT } from "./api-advisor";
import { apiRequest } from "./api-automation-packs";
import type { ApiResult } from "./api-automation-packs";

/** `GET /api/advisor/opportunities/:key/change` body. */
export interface OpportunityChange {
  key: string;
  title: string;
  /** What the feature does once it is on. */
  effect: string;
  /** Every repository the change affects. */
  repos: string[];
  /** Unified diff of `workspace.toml`. */
  diff: string;
  /** The version of the file the diff is for. */
  baseHash: string;
  /** Path on devintern.com. */
  docsPath?: string;
}

/** `POST /api/advisor/opportunities/:key/enable` body on success. */
export interface EnabledOpportunity {
  key: string;
  /** `applied` once the running worker uses the change. */
  reload: string;
  message: string;
}

const urlOf = (key: string, action: "change" | "enable") =>
  `/api/advisor/opportunities/${encodeURIComponent(key)}/${action}`;

/** The exact change enabling it makes, or why it cannot be enabled (`admin`). */
export const fetchOpportunityChange = (key: string) =>
  apiRequest<OpportunityChange>(urlOf(key, "change"));

/** Make the change that was shown (`admin`); refused when the file changed since. */
export async function enableOpportunity({
  key,
  baseHash,
}: OpportunityChange): Promise<ApiResult<EnabledOpportunity>> {
  const result = await apiRequest<EnabledOpportunity>(urlOf(key, "enable"), {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ baseHash }),
  });
  if (result.ok) window.dispatchEvent(new CustomEvent(ADVISOR_CHANGED_EVENT));
  return result;
}
