/**
 * The bundled automation packs in the dashboard:
 *
 * - `GET /api/automation-packs`: the catalog, and the repositories a pack can go to;
 * - `GET /api/automation-packs/next-run?schedule=…`: check a schedule and say when
 *   it is next due, on this host's clock and time zone;
 * - `POST /api/automations` (`admin`): install a pack from its id, a repository
 *   and a schedule. No other field is accepted, so a caller can never supply
 *   prompt text or a path.
 */

import { existsSync, readFileSync } from "fs";
import { z } from "zod";

import { storeOpportunities } from "../advisor/opportunities";
import {
  hasPack,
  installedPackId,
  packRequirements,
  readPackWorkspace,
} from "../advisor/pack-opportunities";
import { validateCatalog } from "../automation/catalog";
import type { CatalogPack, CatalogSchedule } from "../automation/catalog";
import { freePackAutomationId, installCatalogPack, packPromptText } from "../automation/install";
import { acquireWorkspaceInitLock } from "../init/worker-init-fs";
import { configWriteResult } from "../proposals/apply-config";
import type { ReloadOutcome } from "../proposals/apply-config";
import { writtenConfigPayload } from "../proposals/propose";
import { ProposalStore } from "../state/proposals";
import { workspaceConfigPath } from "../workspace/paths";
import type { RunRecord } from "../state/run-types";
import { trialsUnavailable } from "./dashboard-automation-trial";
import type { DashboardData } from "./dashboard-data";
import { badRequest, conflict } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";
import { MAX_SCHEDULE_CHARS, parsePackSchedule } from "./pack-schedule";

/** Shorter than Bun's 10s idle timeout, so the answer always gets out. */
const RELOAD_WAIT_MS = 6_000;

/** One pack of `GET /api/automation-packs`. */
export interface AutomationPackView {
  id: string;
  name: string;
  description: string;
  /** Cron expression or interval, as `GET /api/automations` shows one. */
  schedule: string;
  openPr: boolean;
  prompt: string;
}

/** `GET /api/automation-packs` body. */
export interface AutomationPacksResponse {
  packs: AutomationPackView[];
  /** Repositories the worker runs automations in; null when `workspace.toml` cannot be read. */
  repos: { name: string; requires?: string[] }[] | null;
  /** Why this dashboard cannot start a trial; absent when it can. */
  trialsUnavailable?: string;
}

/** `addPack` of a trial's run detail: what `POST /api/automations` takes to add what was tried. */
export interface TriedPack {
  packId: string;
  repo: string;
  schedule: string;
}

/** `POST /api/automations` body on success. */
export interface AddedAutomationResponse {
  automationId: string;
  repo: string;
  nextRunAt: number;
  /** `applied` once the running worker serves the new automation. */
  reload: ReloadOutcome["reload"];
  /** What became of the change, as a sentence. */
  message: string;
}

const AddAutomationRequest = z.strictObject({
  packId: z.string().min(1),
  // The characters of a [[repos]] name; it can become part of a file name.
  repo: z.string().regex(/^[A-Za-z0-9._-]+$/),
  schedule: z.string().min(1).max(MAX_SCHEDULE_CHARS),
});

function packView(pack: CatalogPack): AutomationPackView {
  return {
    id: pack.id,
    name: pack.name,
    description: pack.description,
    schedule: pack.schedule.cron ?? pack.schedule.interval ?? "",
    openPr: pack.openPr,
    prompt: packPromptText(pack),
  };
}

function listPacks(data: DashboardData): AutomationPacksResponse {
  const repos = readPackWorkspace(data.workspaceDir)?.config.repos;
  const unavailable = trialsUnavailable(data);
  return {
    packs: validateCatalog().packs.map(packView),
    repos:
      repos?.map((repo) => {
        const requires = packRequirements(repo);
        return { name: repo.name, ...(requires ? { requires } : {}) };
      }) ?? null,
    ...(unavailable ? { trialsUnavailable: unavailable } : {}),
  };
}

/** The pack `run` tried, while its repository does not have it yet; undefined for any other run. */
export function triedPack(workspaceDir: string, run: RunRecord): TriedPack | undefined {
  const { trial, automationId, repo, trialSchedule } = run;
  if (!trial || !repo) return undefined;
  const pack = validateCatalog().packs.find(({ id }) => id === automationId);
  const workspace = readPackWorkspace(workspaceDir);
  if (!pack || !workspace?.config.repos.some(({ name }) => name === repo)) return undefined;
  // An entry of that name may be the person's own rather than the pack.
  const configured = workspace.config.automations.some(
    (automation) => automation.id === automationId && automation.repo === repo,
  );
  if (configured || hasPack(workspace, pack, repo)) return undefined;
  return { packId: pack.id, repo, schedule: trialSchedule ?? packView(pack).schedule };
}

/** Route the two GETs; null for any other path. */
export function routeAutomationPackRead(
  data: DashboardData,
  pathname: string,
  params: URLSearchParams,
): ApiResponse | null {
  if (pathname === "/api/automation-packs") return { status: 200, body: listPacks(data) };
  if (pathname !== "/api/automation-packs/next-run") return null;
  const text = params.get("schedule") ?? "";
  if (text.length > MAX_SCHEDULE_CHARS) return badRequest("schedule is too long");
  const parsed = parsePackSchedule(text);
  if ("error" in parsed) return badRequest(parsed.error);
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  return { status: 200, body: { nextRunAt: parsed.nextRunAt, timeZone } };
}

/** Installer errors are about the request; a file system error is not. */
function installFailure(error: unknown): ApiResponse {
  const message = error instanceof Error ? error.message : String(error);
  const isFileError = error instanceof Error && "code" in error;
  return isFileError
    ? { status: 500, body: { error: `could not add the automation: ${message}` } }
    : conflict(message);
}

/** Pick a free id and install, holding the lock other writers of `workspace.toml` take. */
function installLocked(
  workspaceDir: string,
  request: { pack: CatalogPack; repo: string; schedule: CatalogSchedule },
): { id: string; before: string; after: string } | { failure: ApiResponse } {
  const { pack, repo, schedule } = request;
  const configPath = workspaceConfigPath(workspaceDir);
  const lock = acquireWorkspaceInitLock(workspaceDir);
  if (!lock.ok) return { failure: conflict(lock.error) };
  try {
    const workspace = readPackWorkspace(workspaceDir);
    if (!workspace) {
      // Not the parser's message: it can quote a line that holds a secret.
      return {
        failure: conflict(
          "workspace.toml is missing or invalid; fix it first (`devintern worker doctor` names the problem)",
        ),
      };
    }
    const installed = installedPackId(workspace, pack, repo);
    if (installed !== undefined) {
      return { failure: conflict(`${repo} already has this pack, as automation "${installed}"`) };
    }
    const before = readFileSync(configPath, "utf8");
    const taken = new Set(workspace.config.automations.map((entry) => entry.id));
    const id = freePackAutomationId(pack.id, repo, taken, workspaceDir);
    installCatalogPack({ workspaceDir, pack, repo, id, schedule });
    return { id, before, after: readFileSync(configPath, "utf8") };
  } catch (error) {
    return { failure: installFailure(error) };
  } finally {
    lock.release();
  }
}

/** Run a follow-up of a finished install; its failure must not report the install as failed. */
function afterInstall(what: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    console.warn(`⚠️  Could not ${what}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Keep who changed `workspace.toml` and how, next to the config changes the
 * assistant proposed (`devintern worker proposals list`).
 */
function recordChange(
  dbPath: string,
  change: { before: string; after: string; rationale: string; actor: string },
  result: { summary: string; detail: Record<string, unknown> },
): void {
  const store = new ProposalStore(dbPath);
  try {
    const { id } = store.create({
      kind: "workspace_config",
      payload: writtenConfigPayload(change.before, change.after),
      rationale: change.rationale,
    });
    if (store.claim(id)) store.markApplied(id, result, Date.now(), change.actor);
  } finally {
    store.close();
  }
}

/**
 * `POST /api/automations`: install a bundled pack for one repository, then wait
 * briefly for the running worker to pick it up.
 *
 * @param actor - Audit identity (`dashboard:<login>`)
 */
export async function handleAddAutomationPack(
  data: DashboardData,
  body: unknown,
  actor: string,
): Promise<ApiResponse> {
  const request = AddAutomationRequest.safeParse(body);
  if (!request.success) {
    return badRequest(
      `expected only packId, repo and schedule: ${z.prettifyError(request.error).replace(/\s+/g, " ")}`,
    );
  }
  const { packId, repo } = request.data;
  const pack = validateCatalog().packs.find((candidate) => candidate.id === packId);
  if (!pack) return { status: 404, body: { error: `unknown automation pack "${packId}"` } };
  const parsed = parsePackSchedule(request.data.schedule);
  if ("error" in parsed) return badRequest(parsed.error);

  const { workspaceDir, queueDbPath } = data;
  const hasDb = existsSync(queueDbPath);
  if (hasDb) {
    // Stored while still open, the opportunity is then listed as resolved instead of vanishing.
    afterInstall("store the advisor's opportunities", () =>
      storeOpportunities({ dbPath: queueDbPath, workspaceDir }),
    );
  }
  const installed = installLocked(workspaceDir, { pack, repo, schedule: parsed.schedule });
  if ("failure" in installed) return installed.failure;
  const { id: automationId, before, after } = installed;
  const rationale = `Added automation "${automationId}" from pack "${packId}" for ${repo}`;
  console.log(`🧩 ${rationale} (${actor})`);

  const { summary, hash, outcome } = await configWriteResult(workspaceDir, {
    reloadWaitMs: RELOAD_WAIT_MS,
  });
  if (hasDb) {
    afterInstall("record the configuration change", () =>
      recordChange(
        queueDbPath,
        { before, after, rationale, actor },
        { summary, detail: { hash, automationId, ...outcome } },
      ),
    );
  }
  const added: AddedAutomationResponse = {
    automationId,
    repo,
    nextRunAt: parsed.nextRunAt,
    reload: outcome.reload,
    message: summary,
  };
  return { status: 201, body: added };
}
