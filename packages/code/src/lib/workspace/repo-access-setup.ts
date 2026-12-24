/**
 * Wires {@link RepoAccess} to the workspace: which repositories exist, how
 * their visibility is read, and where a held repository shows up.
 */

import { Database } from "bun:sqlite";
import { PRManager } from "../code-host/manager";
import { isPublicReposScope } from "../config/license-scope";
import type { RepositoryVisibility } from "../code-host/shared";
import { NotificationEmitter, safely } from "../notifications/emitter";
import { configureSqliteConnection } from "../state/sqlite";
import { RepoAccess, setRepoAccess, VISIBILITY_TTL_MS } from "../worker/repo-access";
import type { RepoConfig, WorkspaceConfig } from "./config";
import { buildFleetEventEnv, gitHubSlugFromRemote } from "./env";
import type { WorkerRuntime } from "./worker-runtime";
import { assertStateDbWritable } from "../state/state-write-guard";

/**
 * Visibility of one configured repository, read with the credentials its PR
 * follow-ups use. A `GITHUB_REPO` override that names another repository must
 * be public too.
 */
export async function lookupWorkspaceRepoVisibility(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
): Promise<RepositoryVisibility | undefined> {
  if (!repo.remote) return undefined;
  const env = buildFleetEventEnv(config, repo, workspaceDir);
  const manager = new PRManager(env);
  const remotes = [repo.remote];
  const slug = env.GITHUB_REPO;
  const remoteSlug = gitHubSlugFromRemote(repo.remote);
  if (slug && remoteSlug && slug.toLowerCase() !== remoteSlug.toLowerCase()) {
    remotes.push(`https://github.com/${slug}.git`);
  }
  let visibility: RepositoryVisibility | undefined;
  for (const remote of remotes) {
    visibility = await manager.getRepositoryVisibility(remote);
    if (visibility !== "public") return visibility;
  }
  return visibility;
}

/** Keep one unresolved notification per held repository. */
function recordHeldState(
  dbPath: string,
  repo: string,
  state: { held: true; message: string } | { held: false },
): void {
  safely("repo-license-state", () => {
    assertStateDbWritable(dbPath);
    const db = new Database(dbPath);
    try {
      configureSqliteConnection(db);
      const groupKey = `source_unhealthy:license:${repo}`;
      const emitter = new NotificationEmitter(db);
      if (!state.held) {
        emitter.resolve({ kinds: ["source_unhealthy"], groupKey });
        return;
      }
      emitter.emit({
        kind: "source_unhealthy",
        severity: "high",
        groupKey,
        subject: `source:license:${repo}`,
        repo,
        title: `${repo}: needs a Solo or Team license`,
        body: state.message,
      });
    } finally {
      db.close();
    }
  });
}

/** Say why a free-tier worker with only private repositories will sit idle. */
function warnWhenEverythingIsHeld(access: RepoAccess, config: WorkspaceConfig): void {
  if (!isPublicReposScope() || config.repos.length === 0) return;
  if (config.repos.some((repo) => !access.isHeld(repo.name))) return;
  console.warn(
    "⚠️  No configured repository is confirmed public, so nothing will run: Free for public " +
      "repositories covers only public ones. Private repositories need Solo or Team " +
      "(https://devintern.com/pricing). `devintern worker doctor` shows why each one is held.",
  );
}

/**
 * Register the worker's repository gate, look every repository up before
 * anything polls, and keep the answers fresh.
 */
export async function startRepoAccess(options: {
  runtime: Pick<WorkerRuntime, "onStop" | "onConfigApplied">;
  config: WorkspaceConfig;
  workspaceDir: string;
  dbPath: string;
}): Promise<void> {
  const { runtime, config, workspaceDir, dbPath } = options;
  const access = new RepoAccess({
    repos: () => config.repos.map((repo) => repo.name),
    lookup: async (name) => {
      const repo = config.repos.find((candidate) => candidate.name === name);
      return repo ? lookupWorkspaceRepoVisibility(config, repo, workspaceDir) : undefined;
    },
    onState: (repo, state) => recordHeldState(dbPath, repo, state),
  });
  setRepoAccess(access);
  await access.refresh();
  warnWhenEverythingIsHeld(access, config);
  const timer = setInterval(() => void access.refresh(), VISIBILITY_TTL_MS);
  timer.unref?.();
  runtime.onConfigApplied(() => void access.refresh());
  runtime.onStop("repository access", () => {
    clearInterval(timer);
    setRepoAccess(null);
  });
}
