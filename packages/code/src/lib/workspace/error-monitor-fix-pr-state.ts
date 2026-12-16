/**
 * On-demand state of a recorded fix PR, read from its code host.
 *
 * An `open` row in `agent_prs` is not proof the PR is open: nothing records a
 * Bitbucket merge, and a GitLab merge is only recorded while a poller or
 * webhook is running. A terminal answer is recorded in the registry.
 */

import { z } from "zod";

import { resolveGitLabCodeHostConfig } from "../code-host";
import { GitLabApi } from "../code-host/gitlab/api";
import type {
  AgentPr,
  AgentPrCloseReason,
  AgentPrMergeDetails,
  WorkerState,
} from "../state/worker-state";
import { Utils } from "../utils";
import type { WorkspaceConfig } from "./config";
import { createDependencyMergeStateResolver } from "./dependency-merge-state";
import { buildFleetEventEnv, repoGitHubSlug } from "./env";

type Env = Record<string, string | undefined>;

interface HostAnswer {
  closed: false | { reason: AgentPrCloseReason; merge?: AgentPrMergeDetails };
}

const bitbucketPrSchema = z.object({
  state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]),
  destination: z.object({ branch: z.object({ name: z.string() }).nullish() }).nullish(),
});

const gitLabMrSchema = z.object({
  state: z.enum(["opened", "locked", "merged", "closed"]),
  merged_at: z.string().nullish(),
  target_branch: z.string().nullish(),
});

async function readBitbucket(pr: AgentPr, env: Env, signal: AbortSignal): Promise<HostAnswer> {
  if (!env.BITBUCKET_TOKEN) throw new Error(`no BITBUCKET_TOKEN to read the state of ${pr.webUrl}`);
  const response = await Utils.fetchWithRetry(
    `https://api.bitbucket.org/2.0/repositories/${pr.projectPath}/pullrequests/${pr.changeNumber}`,
    {
      headers: { Authorization: `Bearer ${env.BITBUCKET_TOKEN}`, Accept: "application/json" },
      signal,
    },
  );
  if (!response.ok) throw new Error(`Bitbucket answered ${response.status} for ${pr.webUrl}`);
  const data = bitbucketPrSchema.parse(await response.json());
  if (data.state === "OPEN") return { closed: false };
  if (data.state !== "MERGED") return { closed: { reason: "closed" } };
  return {
    closed: { reason: "merged", merge: { mergedInto: data.destination?.branch?.name } },
  };
}

async function readGitLab(pr: AgentPr, env: Env, signal: AbortSignal): Promise<HostAnswer> {
  // Also refuses when the recorded instance is not the configured one, so the
  // token is never sent anywhere else.
  const config = resolveGitLabCodeHostConfig(pr.instanceUrl, env);
  if (!config.ok) throw new Error(config.message);
  const project = encodeURIComponent(pr.projectId ?? pr.projectPath);
  const data = gitLabMrSchema.parse(
    await new GitLabApi(config).json<unknown>(
      `/projects/${project}/merge_requests/${pr.changeNumber}`,
      { signal },
    ),
  );
  if (data.state === "opened" || data.state === "locked") return { closed: false };
  if (data.state === "closed") return { closed: { reason: "closed" } };
  const mergedAt = data.merged_at ? Date.parse(data.merged_at) : Number.NaN;
  return {
    closed: {
      reason: "merged",
      merge: {
        mergedAt: Number.isFinite(mergedAt) ? mergedAt : undefined,
        mergedInto: data.target_branch ?? undefined,
      },
    },
  };
}

/**
 * Build a check for whether a recorded PR is closed on its code host. Throws
 * when the state cannot be read, so callers never mistake that for "open".
 *
 * @param options.repo - Name of the `[[repos]]` entry whose credentials to use
 */
export function createFixPrClosedCheck(options: {
  config: WorkspaceConfig;
  workspaceDir: string;
  workerState: Pick<WorkerState, "markAgentPrClosed" | "markAgentChangeRequestClosed">;
  repo: string;
}): (pr: AgentPr, signal: AbortSignal) => Promise<boolean> {
  const { config, workspaceDir, workerState } = options;
  const resolveMergeState = createDependencyMergeStateResolver(options);
  return async (pr, signal) => {
    const repo = config.repos.find((candidate) => candidate.name === options.repo);
    if (!repo) throw new Error(`repo ${options.repo} is not registered`);
    if (pr.provider === "github") {
      if (!repoGitHubSlug(repo)) throw new Error(`no GitHub repository to read ${pr.webUrl} from`);
      return (
        (await resolveMergeState({ repo: repo.name, pr: { number: pr.prNumber }, signal })) !== null
      );
    }
    const env = buildFleetEventEnv(config, repo, workspaceDir);
    const { closed } = await (pr.provider === "gitlab" ? readGitLab : readBitbucket)(
      pr,
      env,
      signal,
    );
    if (!closed) return false;
    workerState.markAgentChangeRequestClosed(
      {
        provider: pr.provider,
        instanceUrl: pr.instanceUrl,
        projectId: pr.projectId,
        projectPath: pr.projectPath,
        number: pr.changeNumber,
        webUrl: pr.webUrl,
      },
      closed.reason,
      closed.merge,
    );
    return true;
  };
}
