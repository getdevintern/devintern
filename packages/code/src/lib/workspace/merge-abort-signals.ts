/** Combine the supervisor's drain signal with a caller's cancellation signal. */
export function mergeAbortSignals(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  if (!secondary) return primary;
  if (primary.aborted) return primary;
  if (secondary.aborted) return secondary;
  const controller = new AbortController();
  const forward = (source: AbortSignal) => () => {
    if (!controller.signal.aborted) controller.abort((source as { reason?: unknown }).reason);
  };
  const onPrimary = forward(primary);
  const onSecondary = forward(secondary);
  primary.addEventListener("abort", onPrimary, { once: true });
  secondary.addEventListener("abort", onSecondary, { once: true });
  // The combined signal never outlives the run; dropping listeners on abort is
  // enough, and the pipeline's child close settles the job.
  return controller.signal;
}
