import { useCallback, useEffect, useState } from "react";

export type HostReadState<T> =
  | { status: "loading" }
  | { status: "error"; error: string; prUrl?: string }
  | { status: "loaded"; data: T };

/**
 * One read that waits on the code host, fetched once per visit (and on retry):
 * a diff or its comments are not worth polling. The diff page's local summary
 * uses it too, to stay in step with them.
 */
export function useHostRead<T>(url: string): { state: HostReadState<T>; retry: () => void } {
  const [state, setState] = useState<HostReadState<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    fetch(url, { signal: controller.signal })
      .then(async (response): Promise<HostReadState<T>> => {
        const body: unknown = await response.json().catch(() => null);
        if (response.ok && body) return { status: "loaded", data: body as T };
        const failure = body as { error?: string; prUrl?: string } | null;
        return {
          status: "error",
          error: failure?.error ?? `HTTP ${response.status}`,
          prUrl: failure?.prUrl,
        };
      })
      .catch((cause: unknown): HostReadState<T> => ({
        status: "error",
        error: cause instanceof Error ? cause.message : String(cause),
      }))
      .then((next) => {
        if (!controller.signal.aborted) setState(next);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [url, attempt]);
  return { state, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}
