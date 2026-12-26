/**
 * Bundled automation packs that fit a repository: every signal of the pack's
 * `usefulWhen` holds for the repository, and the pack is not installed there.
 * Reads files and stored numbers only: no agent, no network, no git.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";

import { validateCatalog } from "../automation/catalog";
import type { CatalogPack } from "../automation/catalog";
import {
  freePackAutomationId,
  installedPromptMatches,
  packPromptText,
} from "../automation/install";
import { packInstallsFromComments } from "../automation/pack-comment";
import type { PackInstall } from "../automation/pack-comment";
import { parseWorkspaceConfig } from "../workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config-types";
import { workerWorkspaceView } from "../workspace/manual-only";
import { workspaceConfigPath, worktreesDir } from "../workspace/paths";
import { BASE_WORKTREE_NAME, PR_JOB_WORKTREE_NAME } from "../workspace/repo-manager";
import type { CheckoutFiles } from "./checkout-files";
import type { HostActivity } from "./host-activity";
import { hostRepository, repoHostEnv } from "./host-repository";
import type { Env } from "./host-repository";
import { signalEvidence } from "./signals";
import type { AdvisorOpportunity, OpportunityDraft } from "./types";

/** Titles by pack id: what the repository gains. */
const TITLES: Record<string, (repo: string) => string> = {
  "dependency-security": (repo) => `Keep ${repo}'s dependencies free of known vulnerabilities`,
  "docs-drift": (repo) => `Keep ${repo}'s documentation true as its code changes`,
  "ci-red-fixer": (repo) => `Get ${repo}'s default branch green again when CI fails`,
  "flaky-test-finder": (repo) => `Stabilize ${repo}'s flaky tests`,
  "review-lessons": (repo) => `Turn ${repo}'s repeated review feedback into agent instructions`,
};

/**
 * The worker's persistent checkouts of a repository, in the order they are
 * looked for: the one automations run in, then the one PR jobs start from.
 */
const CHECKOUT_NAMES = [BASE_WORKTREE_NAME, PR_JOB_WORKTREE_NAME];

export interface PackWorkspace {
  config: WorkspaceConfig;
  workspaceDir: string;
  /** By automation id, from the comments the pack installer writes. */
  installedFrom: ReadonlyMap<string, PackInstall>;
}

/** The workspace as configured now; null when `workspace.toml` is missing or invalid. */
export function readPackWorkspace(workspaceDir: string): PackWorkspace | null {
  try {
    const path = workspaceConfigPath(workspaceDir);
    const text = readFileSync(path, "utf8");
    return {
      config: workerWorkspaceView(parseWorkspaceConfig(text, path)),
      workspaceDir,
      installedFrom: packInstallsFromComments(text),
    };
  } catch {
    return null;
  }
}

/** Entries that run in `repo`; one without a `repo` counts for every repository. */
const entriesFor = ({ config }: PackWorkspace, repo: string) =>
  config.automations.filter((entry) => entry.repo === undefined || entry.repo === repo);

/** Id of the automation the pack was installed as for `repo`, enabled or not. */
export function installedPackId(
  workspace: PackWorkspace,
  pack: CatalogPack,
  repo: string,
): string | undefined {
  const prompt = packPromptText(pack);
  return entriesFor(workspace, repo).find(
    (entry) =>
      workspace.installedFrom.get(entry.id)?.packId === pack.id ||
      installedPromptMatches(entry, prompt, workspace.workspaceDir),
  )?.id;
}

/** Whether `repo` already has the pack under any id, or a hand-written automation with its id. */
export function hasPack(workspace: PackWorkspace, pack: CatalogPack, repo: string): boolean {
  return (
    entriesFor(workspace, repo).some((entry) => entry.id === pack.id) ||
    installedPackId(workspace, pack, repo) !== undefined
  );
}

/** The worker's checkout of `repo`; undefined when there is none yet. */
export function checkoutOf(workspaceDir: string, repo: string): string | undefined {
  return CHECKOUT_NAMES.map((name) => join(worktreesDir(workspaceDir), repo, name)).find((path) =>
    existsSync(path),
  );
}

/**
 * The packs read pull requests and CI with the code host's CLI. Named until the
 * worker has seen it installed and signed in.
 */
export function packRequirements(
  { config, workspaceDir }: PackWorkspace,
  repo: RepoConfig,
  cliReady: boolean | null = null,
): string[] | undefined {
  if (cliReady) return undefined;
  let env: Env = repo.env;
  try {
    env = repoHostEnv(config, repo, workspaceDir);
  } catch {
    // An unreadable env file: the inline settings may still tell.
  }
  const host =
    hostRepository(repo.remote, env) ??
    // Only the GitLab tracker is configured; the repository may be on the same instance.
    hostRepository(repo.remote, { GITLAB_CODE_HOST_URL: env.GITLAB_BASE_URL });
  if (host?.provider === "github") return ["gh signed in on the worker host"];
  if (host?.provider === "gitlab") return ["glab signed in on the worker host"];
  return undefined;
}

interface PackEvaluation {
  /** Packs worth suggesting, by repository in configured order, then in catalog order. */
  drafts: OpportunityDraft[];
  /** Keys of packs it cannot be told for: stored opportunities keep their state. */
  unknownKeys: Set<string>;
}

/**
 * Judge every pack for every repository.
 *
 * @param filesOf - The files of a repository's checkout, when there is one
 * @param hostActivity - The numbers of a repository's code host
 * @param only - Name of the one repository to judge
 */
export function packOpportunities(
  workspace: PackWorkspace,
  filesOf: (repo: string) => CheckoutFiles | undefined,
  hostActivity: (repo: RepoConfig) => HostActivity | undefined,
  only?: string,
): PackEvaluation {
  const packs = validateCatalog().packs.filter((pack) => pack.usefulWhen !== undefined);
  const unknownKeys = new Set<string>();
  const repos = workspace.config.repos.filter(({ name }) => only === undefined || name === only);
  const drafts = repos.flatMap((repo) => {
    const files = filesOf(repo.name);
    const host = hostActivity(repo);
    const sources = { ...(files ? { files } : {}), ...(host ? { host } : {}) };
    const requires = packRequirements(workspace, repo, host?.cliReady);
    return packs.flatMap((pack): OpportunityDraft[] => {
      if (hasPack(workspace, pack, repo.name)) return [];
      const key = `pack:${pack.id}:${repo.name}`;
      const evidence = (pack.usefulWhen ?? []).map((signal) => signalEvidence(signal, sources));
      if (evidence.length === 0 || evidence.includes(null)) return [];
      if (evidence.includes(undefined)) {
        unknownKeys.add(key);
        return [];
      }
      return [
        {
          key,
          repo: repo.name,
          title: TITLES[pack.id]?.(repo.name) ?? `${pack.name} for ${repo.name}`,
          detail: `${repo.name} has ${evidence.join(", and ")}.`,
          action: { kind: "add_pack", packId: pack.id },
          ...(requires ? { requires } : {}),
          docsPath: "/docs/code/automation-packs",
        },
      ];
    });
  });
  return { drafts, unknownKeys };
}

/**
 * Name the id to install a pack under where its own is taken: by another
 * automation, by a prompt file, or by an earlier one of these opportunities.
 */
export function withAutomationIds(
  opportunities: readonly AdvisorOpportunity[],
  workspaceDir: string,
): AdvisorOpportunity[] {
  const automations = readPackWorkspace(workspaceDir)?.config.automations ?? [];
  const taken = new Set(automations.map((entry) => entry.id));
  return opportunities.map((opportunity) => {
    const { action } = opportunity;
    if (opportunity.status !== "open" || action.kind !== "add_pack") return opportunity;
    const id = freePackAutomationId(action.packId, opportunity.repo, taken, workspaceDir);
    taken.add(id);
    return id === action.packId
      ? opportunity
      : { ...opportunity, action: { ...action, automationId: id } };
  });
}
