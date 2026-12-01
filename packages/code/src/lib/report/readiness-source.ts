/**
 * The CLI's readiness source for `devintern report`: `devintern worker doctor
 * --offline` checks plus the `devintern sandbox` verdict for the configured
 * harness. Unredacted; `buildReportReadiness` bounds and redacts the result.
 *
 * Kept out of `api.ts`/`collect.ts` because it loads workspace and harness
 * code, which `@getdevintern/code/report` consumers do not have.
 */

import { existsSync, readFileSync } from "node:fs";
import {
  activeSandboxName,
  decideHarnessSandbox,
  detectSandboxProviders,
  detectionForHarness,
  getHarness,
  parseHarnessList,
} from "@devintern/agent-harness";
import type { HarnessSandboxDecision } from "@devintern/agent-harness";
import { buildSandboxDoctorReport } from "../agent/sandbox";
import { primaryHarnessName } from "../agent/selection";
import { gitCommitIdentityCheck } from "../observability/git-identity-readiness";
import {
  collectWorkerDoctorChecks,
  defaultCheckHarness,
  defaultCheckSandbox,
} from "../observability/worker-readiness";
import type { WorkerDoctorDeps } from "../observability/worker-readiness";
import { parseWorkspaceConfig } from "../workspace/config";
import { parseEnvFile } from "../workspace/env";
import { resolveWorkspaceDir, workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { parseRepoSlug } from "./redact";
import type { ReportReadinessInput, ReportSandboxVerdict } from "./types";

type Env = Record<string, string | undefined>;

/** Compact, serializable form of a shared-picker decision. */
function describeDecision(decision: HarnessSandboxDecision): ReportSandboxVerdict["nextRun"] {
  switch (decision.kind) {
    case "provider":
      return { kind: decision.kind, provider: decision.provider.name };
    case "inherited":
      return { kind: decision.kind, provider: decision.activeSandbox };
    case "error":
      return { kind: decision.kind, reason: decision.reason, message: decision.message };
    case "unsandboxed":
      return { kind: decision.kind, message: decision.warning };
    case "none":
      return { kind: decision.kind };
  }
}

/**
 * The `devintern sandbox` verdict for the primary harness, over `env`.
 *
 * Detection only (no harness preflight spawn); the doctor's `sandbox` check
 * already carries the preflight result.
 */
export async function sandboxVerdict(env: Env): Promise<ReportSandboxVerdict> {
  const configured = env.AGENT_SANDBOX?.trim() || "none";
  const harness = primaryHarnessName(env.AGENT_HARNESS);
  const detections = await detectSandboxProviders();
  const activeSandbox = activeSandboxName();
  const decision = decideHarnessSandbox({
    sandboxName: configured,
    harnessName: harness,
    detections,
    activeSandbox,
  });
  const requested = parseHarnessList(env.AGENT_HARNESS);
  const harnessChain = requested
    .map((name) => getHarness(name)?.name)
    .filter((name): name is string => name !== undefined);
  const unknownPrimary =
    requested[0] !== undefined && !getHarness(requested[0]) ? requested[0] : undefined;
  const report = buildSandboxDoctorReport(
    detections,
    configured,
    "workspace",
    harness,
    process.platform,
    { activeSandbox, harnessChain, unknownPrimary },
  );
  const native = detections.find((d) => d.provider.name === "native");
  const nativeDetection = native ? detectionForHarness(native.detection, harness) : undefined;
  return {
    configured,
    harness,
    nextRun: describeDecision(decision),
    nextRunFails: report.nextRunFails,
    ...(nativeDetection
      ? {
          native: {
            available: nativeDetection.available,
            ...(nativeDetection.reason ? { reason: nativeDetection.reason } : {}),
          },
        }
      : {}),
  };
}

/**
 * Identifiers from `workspace.toml` that doctor details can print: repository
 * remotes and slugs, and repo and team names, quoted or bare (team names also
 * cover the work-source labels built from them). Empty when the config cannot be read.
 */
export function workspaceIdentifiers(
  configPath: string,
): NonNullable<ReportReadinessInput["identifiers"]> {
  try {
    const config = parseWorkspaceConfig(readFileSync(configPath, "utf8"), configPath);
    const identifiers: NonNullable<ReportReadinessInput["identifiers"]> = [];
    for (const repo of config.repos) {
      // The doctor quotes each repo's full remote; a self-hosted host or
      // nested-group path is private beyond the `owner/repo` slug. The longer
      // remote is applied before the slug (buildReportReadiness sorts by length).
      const remote = repo.remote?.trim();
      if (remote) {
        identifiers.push({ text: remote, replacement: "<remote>" });
        const bare = remote.replace(/\.git\/?$/, "");
        if (bare !== remote) identifiers.push({ text: bare, replacement: "<remote>" });
      }
      const slug = repo.remote ? parseRepoSlug(repo.remote) : null;
      if (slug) identifiers.push({ text: slug, replacement: "<repo>" });
      identifiers.push({ text: `"${repo.name}"`, replacement: '"<repo>"' });
      identifiers.push({ text: repo.name, replacement: "<repo>" });
    }
    // Work-source labels (`jira (team "x")`) are built from these names, and a
    // detail may print one bare (`x: skipped`), so mask the bare name as well.
    for (const team of config.teams) {
      identifiers.push({ text: `"${team.name}"`, replacement: '"<team>"' });
      identifiers.push({ text: team.name, replacement: "<team>" });
    }
    return identifiers;
  } catch {
    return [];
  }
}

/** The commit author name in a `git-identity` detail ("Name <email> ..."). */
function maskAuthorName(id: string, detail: string): string {
  return id === "git-identity" ? detail.replace(/^[^<\n]+(?= <[^>]*@)/, "<name>") : detail;
}

/**
 * `fn`, refusing to start once `signal` is aborted. Guards the doctor checks
 * that spawn processes (git, agent CLIs, sandbox probes), so an abandoned
 * collection stops launching them. The doctor records a refused harness or
 * sandbox check as failed and moves on; the caller discards that result.
 */
function unlessAborted<A extends unknown[], R>(
  signal: AbortSignal,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    signal.throwIfAborted();
    return fn(...args);
  };
}

/** Doctor deps that stop spawning probes once `signal` is aborted. */
function abortableDoctorDeps(signal: AbortSignal): WorkerDoctorDeps {
  return {
    checkGitIdentity: unlessAborted(signal, gitCommitIdentityCheck),
    checkHarness: unlessAborted(signal, defaultCheckHarness),
    checkSandbox: unlessAborted(signal, defaultCheckSandbox),
  };
}

/** Where and how long {@link collectWorkspaceReadiness} runs. */
export interface WorkspaceReadinessOptions {
  /**
   * Workspace home to diagnose. Defaults to the one `processEnv` resolves to;
   * the dashboard passes the workspace it serves.
   */
  workspaceDir?: string;
  /** Stops the remaining checks once aborted (the report's budget ran out). */
  signal?: AbortSignal;
}

/**
 * Readiness for the worker workspace on this host, or null when there is no
 * `workspace.toml` (a plain checkout has no worker to diagnose).
 *
 * @param processEnv - Environment of the report process.
 * @param options - Workspace override and abort signal.
 */
export async function collectWorkspaceReadiness(
  processEnv: Env = process.env,
  options: WorkspaceReadinessOptions = {},
): Promise<ReportReadinessInput | null> {
  const { signal } = options;
  signal?.throwIfAborted();
  const workspaceDir = options.workspaceDir ?? resolveWorkspaceDir(processEnv);
  const configPath = workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) return null;
  const workspaceEnv: Env = { ...processEnv, ...parseEnvFile(workspaceEnvPath(workspaceDir)) };
  // Offline: no tracker, repository, or license network probes.
  const [checks, sandbox] = await Promise.all([
    collectWorkerDoctorChecks(
      { offline: true },
      {
        processEnv,
        resolveWorkspaceDir: () => workspaceDir,
        ...(signal ? abortableDoctorDeps(signal) : {}),
      },
    ),
    sandboxVerdict(workspaceEnv),
  ]);
  // Past the budget the report has already recorded a timeout; drop this result.
  signal?.throwIfAborted();
  return {
    checks: checks.map((check) => ({
      id: check.id,
      status: check.status,
      ...(check.detail ? { detail: maskAuthorName(check.id, check.detail) } : {}),
    })),
    sandbox,
    identifiers: workspaceIdentifiers(configPath),
  };
}
