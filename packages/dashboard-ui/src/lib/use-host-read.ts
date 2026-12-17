import { useCallback, useEffect, useState } from "react";

import { errorOf, isRecord, str } from "./parse";
import type { Parser } from "./parse";

export type HostReadState<T> =
  | { status: "loading" }
  | { status: "error"; error: string; prUrl?: string }
  | { status: "loaded"; data: T };

/**
 * One read that waits on the code host, fetched once per visit (and on retry):
 * a diff or its comments are not worth polling. `parse` turns the body into `T`
 * and must be stable (module-level).
 */
export function useHostRead<T>(
  url: string,
  parse: Parser<T>,
): { state: HostReadState<T>; retry: () => void } {
  const [state, setState] = useState<HostReadState<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    fetch(url, { signal: controller.signal })
      .then(async (response): Promise<HostReadState<T>> => {
        const body: unknown = await response.json().catch(() => null);
        if (response.ok && body) return { status: "loaded", data: parse(body) };
        return {
          status: "error",
          error: errorOf(body) ?? `HTTP ${response.status}`,
          prUrl: isRecord(body) ? str(body.prUrl) : undefined,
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
  }, [url, parse, attempt]);
  return { state, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}
