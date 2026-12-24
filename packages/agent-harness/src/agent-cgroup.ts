/**
 * Per-job memory limits: the worker gives each job a child cgroup for its
 * agents (`code/src/lib/worker/job-cgroup.ts`), so that an OOM kill among them
 * cannot take the job CLI that has to report it.
 */

import { writeFileSync } from "fs";

/** Set on a memory-limited job: the `cgroup.procs` file agents are moved into. */
export const AGENT_CGROUP_PROCS_ENV = "DEVINTERN_JOB_AGENT_CGROUP";

/**
 * Move a just-spawned agent into the job's agent cgroup, if the job has one.
 * Its descendants start there too. On failure it stays with the job, still
 * under the job's cap.
 *
 * @param pid - The agent's PID; undefined when the spawn failed.
 * @param env - The job's environment.
 */
export function joinAgentCgroup(
  pid: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const procs = env[AGENT_CGROUP_PROCS_ENV];
  if (!procs || pid === undefined) return;
  try {
    writeFileSync(procs, String(pid));
  } catch {
    // Already exited, or the cgroup is gone.
  }
}
