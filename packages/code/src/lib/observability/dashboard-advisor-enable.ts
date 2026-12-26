/**
 * Enabling a worker feature the advisor suggests:
 *
 * - `GET /api/advisor/opportunities/:key/change` (`admin`): the exact change of
 *   `workspace.toml`, what it affects, and the hash of the file it was made for;
 * - `POST /api/advisor/opportunities/:key/enable` (`admin`): make that change.
 *   The body is only the hash. The change follows from the key, and the
 *   opportunity's conditions are evaluated again first.
 */

import { existsSync } from "fs";
import { z } from "zod";

import { applyFeatureChange, featureChange } from "../advisor/config-change";
import { openOpportunity, storeOpportunities } from "../advisor/opportunities";
import type { AdvisorOpportunity } from "../advisor/types";
import { applyProposal, discardProposal } from "../proposals/apply";
import {
  proposeWorkspaceChange,
  validateWorkspaceConfigText,
  writtenConfigPayload,
} from "../proposals/propose";
import { readWorkspaceText } from "../proposals/workspace-text";
import { ProposalStore } from "../state/proposals";
import { workspaceConfigPath } from "../workspace/paths";
import type { DashboardData } from "./dashboard-data";
import { badRequest, conflict } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";

/** Shorter than Bun's 10s idle timeout, so the answer always gets out. */
const RELOAD_WAIT_MS = 6_000;

/** `GET /api/advisor/opportunities/:key/change` body. */
export interface OpportunityChangeResponse {
  key: string;
  title: string;
  /** What the feature does once it is on. */
  effect: string;
  /** Every repository the change affects. */
  repos: string[];
  /** Unified diff of `workspace.toml`, with secrets hidden. */
  diff: string;
  /** The version of the file the diff is for; `enable` takes it back. */
  baseHash: string;
  docsPath?: string;
}

/** `POST /api/advisor/opportunities/:key/enable` body on success. */
export interface EnabledOpportunityResponse {
  key: string;
  /** `applied` once the running worker uses the new configuration. */
  reload: string;
  /** What became of the change, as a sentence. */
  message: string;
}

const EnableRequest = z.strictObject({ baseHash: z.string().regex(/^[0-9a-f]{64}$/) });

const STALE =
  "workspace.toml changed since this was shown; close this and look at the change again";
const UNREADABLE =
  "workspace.toml is missing or invalid; fix it first (`devintern worker doctor` names the problem)";

interface PlannedChange {
  opportunity: AdvisorOpportunity;
  effect: string;
  repos: string[];
  before: { text: string; hash: string };
  after: string;
}

/** What enabling `key` would write now, or why it cannot be enabled. */
function planChange(
  { queueDbPath, workspaceDir }: DashboardData,
  key: string,
): PlannedChange | { refused: ApiResponse } {
  const change = featureChange(key);
  if (!change) {
    return { refused: { status: 404, body: { error: `"${key}" is not a feature to enable` } } };
  }
  // Read first: a later edit is then caught by the hash.
  const before = readWorkspaceText(workspaceConfigPath(workspaceDir));
  if (!before) return { refused: conflict(UNREADABLE) };
  let opportunity: AdvisorOpportunity | null;
  try {
    opportunity = existsSync(queueDbPath)
      ? openOpportunity({ dbPath: queueDbPath, workspaceDir }, key)
      : null;
  } catch {
    // Not the parser's message: it can quote a line that holds a secret.
    return { refused: conflict(UNREADABLE) };
  }
  if (!opportunity || opportunity.action.kind !== "config_change") {
    return {
      refused: conflict(
        `"${key}" is not suggested any more: it is on already, was dismissed, or its conditions no longer hold`,
      ),
    };
  }
  const after = applyFeatureChange(before.text, change);
  if (after === null) {
    const { lines, section } = opportunity.action;
    return {
      refused: conflict(
        `workspace.toml is written in a way this cannot edit safely; set ${lines.join(", ")} under ${section} by hand`,
      ),
    };
  }
  return { opportunity, effect: change.effect, repos: opportunity.action.repos, before, after };
}

function keyOf(pathname: string, action: "change" | "enable"): string | null {
  const segment = new RegExp(`^/api/advisor/opportunities/([^/]+)/${action}$`).exec(pathname)?.[1];
  if (segment === undefined) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    // Names no feature either way.
    return segment;
  }
}

/** Route the preview; null for any other path. */
export function routeOpportunityChange(data: DashboardData, pathname: string): ApiResponse | null {
  const key = keyOf(pathname, "change");
  if (key === null) return null;
  const plan = planChange(data, key);
  if ("refused" in plan) return plan.refused;
  const { opportunity, effect, repos, before, after } = plan;
  const valid = validateWorkspaceConfigText(data.workspaceDir, after);
  if (!valid.ok) return conflict(`the change is not valid here: ${valid.errors.join("; ")}`);
  const body: OpportunityChangeResponse = {
    key,
    title: opportunity.title,
    effect,
    repos,
    diff: writtenConfigPayload(before.text, after).diff,
    baseHash: before.hash,
    ...(opportunity.docsPath ? { docsPath: opportunity.docsPath } : {}),
  };
  return { status: 200, body };
}

/** Propose the change and apply it at once, on behalf of the person who confirmed it. */
async function applyChange(
  { queueDbPath, workspaceDir }: DashboardData,
  { opportunity, before, after }: PlannedChange,
  actor: string,
): Promise<ApiResponse> {
  const store = new ProposalStore(queueDbPath);
  try {
    const proposed = proposeWorkspaceChange(
      { workspaceDir, store },
      { toml: after, baseHash: before.hash, rationale: `Advisor: ${opportunity.title}` },
    );
    if (!proposed.ok) return conflict(proposed.errors.join("; "));
    const { id } = proposed.proposal;
    const outcome = await applyProposal(
      { workspaceDir, store, config: { reloadWaitMs: RELOAD_WAIT_MS } },
      id,
      { actor },
    );
    if (!outcome.ok) {
      // Left pending, someone could apply it later without the conditions being checked.
      discardProposal(store, id, actor);
      return conflict(outcome.code === "conflict" ? STALE : outcome.error);
    }
    const { summary = "", detail } = outcome.proposal.result ?? {};
    const body: EnabledOpportunityResponse = {
      key: opportunity.key,
      reload: String(detail?.reload ?? "timeout"),
      message: summary,
    };
    return { status: 200, body };
  } finally {
    store.close();
  }
}

/**
 * Route enabling a feature; null for any other path.
 *
 * @param actor - Audit identity (`dashboard:<login>`)
 */
export async function routeOpportunityEnable(
  data: DashboardData,
  pathname: string,
  readBody: () => Promise<unknown>,
  actor: string,
): Promise<ApiResponse | null> {
  const key = keyOf(pathname, "enable");
  if (key === null) return null;
  const request = EnableRequest.safeParse(await readBody());
  if (!request.success) {
    return badRequest("expected only baseHash, as /change returned it");
  }
  const plan = planChange(data, key);
  if ("refused" in plan) return plan.refused;
  if (plan.before.hash !== request.data.baseHash) return conflict(STALE);
  try {
    // Stored while still open, the opportunity is then listed as resolved instead of vanishing.
    storeOpportunities({ dbPath: data.queueDbPath, workspaceDir: data.workspaceDir });
  } catch (error) {
    console.warn(`⚠️  Could not store the advisor's opportunities: ${String(error)}`);
  }
  const response = await applyChange(data, plan, actor);
  if (response.status === 200) console.log(`🧩 Enabled ${key} (${actor})`);
  return response;
}
