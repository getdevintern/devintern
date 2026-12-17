/**
 * In-process claim on a ticket while a fleet run of it is queued or running.
 * The poller, the relay evaluator, delegation, and retries acquire tickets
 * independently but all execute through the fleet executor, which claims here,
 * so one ticket never has two runs at once. A queued run has no run record
 * yet, so the run store cannot answer this.
 */

export interface TaskClaim {
  /** Supervisor source label of the claimant, e.g. `poll:linear`. */
  source: string;
  /** Whether the task process has been started. */
  started: boolean;
  /** Stop the task process like `worker cancel` does; set once it has started. */
  stop?: () => void;
  /** The started task process: when, and the repository it works on. */
  run?: {
    startedAt: number;
    remote: string;
    /** Environment the process got, which carries its code-host credentials. */
    env: Record<string, string | undefined>;
  };
  /** Resolves when the claim is released, with the run over either way. */
  released: Promise<void>;
}

const claims = new Map<string, TaskClaim>();

const prefix = (workspaceDir: string, team: string | undefined) =>
  `${workspaceDir}\0${team ?? ""}\0`;

/** @returns `null` while another run holds the ticket. */
export function claimTask(
  workspaceDir: string,
  team: string | undefined,
  taskKey: string,
  source: string,
): { claim: TaskClaim; release: () => void } | null {
  const key = prefix(workspaceDir, team) + taskKey;
  if (claims.has(key)) return null;
  const { promise: released, resolve } = Promise.withResolvers<void>();
  const claim: TaskClaim = { source, started: false, released };
  claims.set(key, claim);
  const release = () => {
    claims.delete(key);
    resolve();
  };
  return { claim, release };
}

export function findTaskClaim(
  workspaceDir: string,
  team: string | undefined,
  taskKey: string,
): TaskClaim | undefined {
  return claims.get(prefix(workspaceDir, team) + taskKey);
}

/** Keys of a team's tickets claimed by anyone other than `source`. */
export function tasksClaimedElsewhere(
  workspaceDir: string,
  team: string | undefined,
  source: string,
): string[] {
  const start = prefix(workspaceDir, team);
  return [...claims]
    .filter(([key, claim]) => key.startsWith(start) && claim.source !== source)
    .map(([key]) => key.slice(start.length));
}
