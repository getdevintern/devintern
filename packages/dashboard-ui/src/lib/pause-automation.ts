/** Pausing an automation (see `dashboard-automation-pause.ts` in `packages/code`). */

import { ADVISOR_CHANGED_EVENT } from "./api-advisor";
import type { AdvisorFinding } from "./api-advisor";
import { apiRequest } from "./api-automation-packs";
import type { ApiResult } from "./api-automation-packs";

/** `POST /api/automations/:id/pause` body on success. */
export interface PausedAutomation {
  automationId: string;
  /** `applied` once the running worker stopped scheduling it. */
  reload: string;
  message: string;
}

const NO_RESULT_CHECK = "automation-no-result";

/** The automation a finding offers to pause, or null for any other finding. */
export function pausableAutomation({ key, check, status }: AdvisorFinding): string | null {
  return check === NO_RESULT_CHECK && status === "open" ? key.slice(check.length + 1) : null;
}

/** Set `enabled = false` for the automation (`admin`); the advisor's lists reload at once. */
export async function pauseAutomation(automationId: string): Promise<ApiResult<PausedAutomation>> {
  const result = await apiRequest<PausedAutomation>(
    `/api/automations/${encodeURIComponent(automationId)}/pause`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
  );
  if (result.ok) window.dispatchEvent(new CustomEvent(ADVISOR_CHANGED_EVENT));
  return result;
}
