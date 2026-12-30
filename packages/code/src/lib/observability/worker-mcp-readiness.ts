/**
 * `worker doctor` row for the extra MCP servers worker runs get
 * (`[mcp_servers.<name>]` in `workspace.toml`): for every declared server and
 * repo it applies to, which harness entries can take it and which would leave
 * it out of the run, and why (an unset env variable, a harness that cannot
 * limit the server's tools, a sandbox that cannot start it).
 */

import { getHarness, parseHarnessList } from "@devintern/agent-harness";

import { planWorkerMcp } from "../agent/worker-mcp";
import { mcpServerAppliesToRepo } from "../workspace/mcp-servers";
import type { WorkspaceConfig } from "../workspace/config-types";
import type { HarnessEnvScope } from "./harness-readiness";
import type { ReadinessCheck } from "./readiness";

/**
 * Build the MCP server check, or undefined when no server is declared.
 *
 * @param config - Parsed workspace config
 * @param scopes - Composed spawn environments per repo (`harnessEnvScopes`)
 */
export function workerMcpCheck(
  config: Pick<WorkspaceConfig, "repos" | "mcpServers">,
  scopes: readonly HarnessEnvScope[],
): ReadinessCheck | undefined {
  const declared = config.mcpServers ?? [];
  if (declared.length === 0) return undefined;
  const items: string[] = [];
  let problems = 0;
  for (const server of declared) {
    const repos = config.repos.filter((repo) => mcpServerAppliesToRepo(server, repo.name));
    if (repos.length === 0) {
      items.push(`${server.name}: applies to no registered repo`);
      problems++;
      continue;
    }
    for (const repo of repos) {
      const scope = scopes.find((candidate) => candidate.repo === repo.name);
      const env = scope?.env ?? {};
      for (const harnessName of parseHarnessList(env.AGENT_HARNESS)) {
        const harness = getHarness(harnessName);
        if (!harness) continue; // the harness check reports unknown names
        const plan = planWorkerMcp({
          harness,
          declared: [server],
          repo: repo.name,
          env,
          sandbox: env.AGENT_SANDBOX?.trim() || undefined,
        });
        const skipped = plan.skipped[0];
        if (skipped) problems++;
        items.push(
          `${server.name} on ${repo.name} (${harness.name}): ` +
            (skipped ? `left out, ${skipped.reason}` : "ok"),
        );
      }
    }
  }
  return {
    id: "mcp-servers",
    label: "Worker MCP servers",
    status: problems > 0 ? "warn" : "ok",
    detail:
      problems > 0
        ? `${problems} server/harness pair(s) would be left out of runs`
        : `${declared.length} declared`,
    ...(problems > 0
      ? { hint: "Fix the reason shown, or switch AGENT_HARNESS to a harness that supports it" }
      : {}),
    items,
  };
}
