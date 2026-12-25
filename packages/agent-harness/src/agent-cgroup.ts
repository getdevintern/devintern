/**
 * Per-job memory limits: the worker gives each job a child cgroup for its
 * agents (`code/src/lib/worker/job-cgroup.ts`), so that an OOM kill among them
 * cannot take the job CLI that has to report it.
 */

import { readFileSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";

/** Set on a memory-limited job: the `cgroup.procs` file of its agent cgroup. */
export const AGENT_CGROUP_PROCS_ENV = "DEVINTERN_JOB_AGENT_CGROUP";

/** This process's cgroup v2 path, if any. */
function ownCgroup(selfCgroupFile: string): string | undefined {
  try {
    return /^0::(.+)$/m.exec(readFileSync(selfCgroupFile, "utf8"))?.[1]?.trim();
  } catch {
    return undefined;
  }
}

/**
 * Spawn an agent inside the job's agent cgroup, if the job has one.
 *
 * A child starts in its parent's cgroup, so this process enters the agent
 * cgroup for the (synchronous) spawn and then returns to its own. Moving the
 * child afterwards would race it: what it allocated or forked by then would
 * stay with the job CLI. On failure the agent stays with the job, still under
 * the job's limit.
 *
 * @param spawn - Starts the agent synchronously.
 * @param env - The job's environment.
 * @param selfCgroupFile - This process's cgroup membership file (tests).
 * @returns What `spawn` returned.
 */
export function spawnInAgentCgroup<T>(
  spawn: () => T,
  env: NodeJS.ProcessEnv = process.env,
  selfCgroupFile = "/proc/self/cgroup",
): T {
  const agentProcs = env[AGENT_CGROUP_PROCS_ENV];
  if (!agentProcs) return spawn();
  const agents = dirname(agentProcs);
  const own = ownCgroup(selfCgroupFile);
  // Only the job CLI, which runs in a sibling of the agent cgroup, moves. A
  // CLI started by an agent is in the agent cgroup already and must stay.
  if (
    !own ||
    basename(own) === basename(agents) ||
    basename(dirname(own)) !== basename(dirname(agents))
  ) {
    return spawn();
  }
  const pid = String(process.pid);
  try {
    writeFileSync(agentProcs, pid);
  } catch {
    return spawn();
  }
  try {
    return spawn();
  } finally {
    try {
      writeFileSync(join(dirname(agents), basename(own), "cgroup.procs"), pid);
    } catch {
      // The cgroup is gone; the job is being torn down.
    }
  }
}
