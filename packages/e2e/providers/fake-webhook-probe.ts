/**
 * The request a tracker fake sends to a new webhook's target, as the real
 * provider does during creation. Loopback targets only, so a wrong target
 * cannot send anything off the machine.
 *
 * @returns The target's response, or null when it is not loopback or unreachable
 */
export async function probeWebhookTarget(
  target: string,
  init: RequestInit,
): Promise<Response | null> {
  try {
    if (new URL(target).hostname !== "127.0.0.1") return null;
    return await fetch(target, { ...init, redirect: "manual", signal: AbortSignal.timeout(5_000) });
  } catch {
    return null;
  }
}
