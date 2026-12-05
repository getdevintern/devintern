/** The plan supervisor running in this process, so a dashboard action can wake it. */

/** What a caller outside the supervisor may ask of it. */
export interface SupervisorHandle {
  /** Run a pass soon. */
  kick(): void;
}

let current: SupervisorHandle | null = null;

/** Register the supervisor running in this process (the worker), or clear it with null. */
export function setPlanSupervisor(supervisor: SupervisorHandle | null): void {
  current = supervisor;
}

/** The supervisor of this process, or null (the dashboard may run apart from the worker). */
export function getPlanSupervisor(): SupervisorHandle | null {
  return current;
}
