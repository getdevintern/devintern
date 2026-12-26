/**
 * GitHub App pairing for the unattended worker.
 *
 * The verified `worker connect github` flow records its outcomes next to the
 * workspace's relay pairing (`<workspace-home>/state/code/github-app.json`).
 * The records say whether GitHub App events (`@mention` handling, PR comment
 * events) were verified by the hosted relay pairing flow for each repository.
 *
 * This is bookkeeping only. In the normal relay-backed workspace path, hosted
 * App credentials stay on DevIntern infrastructure and the worker uses its
 * local `GITHUB_TOKEN` for GitHub API calls, so nothing secret is stored in
 * this file. Customer-owned App credentials are reserved for the advanced
 * no-relay path and are not stored here either.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";

import {
  codeStateDirFor,
  legacyWorkspaceConfigDir,
  resolveWorkspaceDir,
} from "../../workspace/paths";

/** Hosted DevIntern AI GitHub App (same install target as `worker connect`). */
export const GITHUB_APP_INSTALL_URL = "https://github.com/apps/devintern-ai/installations/new";

export interface GitHubAppRecord {
  /** `owner/name` slug of the repository the step ran for. */
  repo: string;
  /** Whether GitHub App events are enabled (installed + connected). */
  enabled: boolean;
  /** When the pairing was confirmed (ISO timestamp); absent when skipped. */
  connectedAt?: string;
  /** When this record was last written (ISO timestamp; set by the saver). */
  recordedAt?: string;
  /** Immutable ids returned by the verified hosted pairing, when available. */
  installationId?: number;
  repositoryId?: number;
}

const GITHUB_APP_RECORD_FILE = "github-app.json";

function githubAppRecordPath(workingDir: string): string {
  return join(codeStateDirFor(workingDir), GITHUB_APP_RECORD_FILE);
}

/**
 * Path to read pairings from: the current location, or the legacy
 * `<workspace>/.devintern-code/` copy until `ensureWorkspaceCodeState` moves it.
 */
function readableGitHubAppRecordPath(workingDir: string): string {
  const current = githubAppRecordPath(workingDir);
  if (existsSync(current)) return current;
  const legacy = join(legacyWorkspaceConfigDir(resolve(workingDir)), GITHUB_APP_RECORD_FILE);
  return existsSync(legacy) ? legacy : current;
}

function parseGitHubAppRecord(record: Partial<GitHubAppRecord>): GitHubAppRecord | null {
  if (typeof record.repo !== "string" || !record.repo) return null;
  return {
    repo: record.repo.toLowerCase(),
    enabled: record.enabled === true,
    connectedAt: typeof record.connectedAt === "string" ? record.connectedAt : undefined,
    recordedAt:
      typeof record.recordedAt === "string" ? record.recordedAt : new Date().toISOString(),
    installationId: typeof record.installationId === "number" ? record.installationId : undefined,
    repositoryId: typeof record.repositoryId === "number" ? record.repositoryId : undefined,
  };
}

/** Load all persisted pairings, migrating the original single-record shape on read. */
export function loadGitHubAppRecords(
  workingDir: string = resolveWorkspaceDir(),
): GitHubAppRecord[] {
  const path = readableGitHubAppRecordPath(workingDir);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as
      | Partial<GitHubAppRecord>
      | { repositories?: Array<Partial<GitHubAppRecord>> };
    const rawRecords = Array.isArray((data as { repositories?: unknown }).repositories)
      ? ((data as { repositories: Array<Partial<GitHubAppRecord>> }).repositories ?? [])
      : [data as Partial<GitHubAppRecord>];
    return rawRecords
      .map(parseGitHubAppRecord)
      .filter((record): record is GitHubAppRecord => record !== null);
  } catch {
    return [];
  }
}

/** Load one persisted pairing, optionally selecting it by repository slug. */
export function loadGitHubAppRecord(
  workingDir: string = resolveWorkspaceDir(),
  repo?: string,
): GitHubAppRecord | null {
  const records = loadGitHubAppRecords(workingDir);
  return repo
    ? (records.find((record) => record.repo === repo.toLowerCase()) ?? null)
    : (records.at(-1) ?? null);
}

/** Persist or replace one repository pairing in the workspace's `state/code/`. */
export function saveGitHubAppRecord(
  record: GitHubAppRecord,
  workingDir: string = resolveWorkspaceDir(),
): void {
  const path = githubAppRecordPath(workingDir);
  mkdirSync(dirname(path), { recursive: true });
  const records = loadGitHubAppRecords(workingDir);
  const normalized = {
    ...record,
    repo: record.repo.toLowerCase(),
    recordedAt: new Date().toISOString(),
  };
  const existingIndex = records.findIndex((candidate) => candidate.repo === normalized.repo);
  if (existingIndex === -1) records.push(normalized);
  else records[existingIndex] = normalized;
  writeFileSync(path, JSON.stringify({ repositories: records }, null, 2) + "\n", "utf8");
}

/**
 * Whether GitHub App credentials are present in the environment
 * (`GITHUB_APP_ID` plus a private key path or base64 blob). Mirrors what
 * `GitHubAppAuth.fromEnvironment` accepts without reading key contents.
 */
export function hasGitHubAppCredentials(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    env.GITHUB_APP_ID && (env.GITHUB_APP_PRIVATE_KEY_PATH || env.GITHUB_APP_PRIVATE_KEY_BASE64),
  );
}

/**
 * Whether the worker's PR follow-ups authenticate as a customer-owned App.
 * API clients load the App from the worker's own environment, so credentials
 * in a repository's or team's env do not count.
 *
 * @param workerEnv - Environment of the worker process
 * @param usesHostedApp - Whether the relay delivers GitHub events (follow-ups
 *   then use tokens only)
 */
export function followUpsUseCustomGitHubApp(
  workerEnv: Record<string, string | undefined>,
  usesHostedApp: boolean,
): boolean {
  return !usesHostedApp && hasGitHubAppCredentials(workerEnv);
}
