/** Injected per-route error answers for the in-process Asana fake (`fake-asana.ts`). */

import { json } from "./fake-asana-http";

/** A route whose requests a test can make fail. */
export type FakeAsanaFailableRoute = "events" | "projectTasks";

/** An injected error answer. */
export interface FakeAsanaFailure {
  status: number;
  /** Sent as `Retry-After`, in seconds. */
  retryAfter?: number;
}

/** Which routes currently fail, and what they answered. */
export class FakeAsanaFailures {
  /** Status of every injected answer, oldest first, per route. */
  readonly served: Record<FakeAsanaFailableRoute, number[]> = { events: [], projectTasks: [] };

  private readonly active = new Map<FakeAsanaFailableRoute, FakeAsanaFailure>();

  /** Make one route answer with `failure`, or pass `null` to serve it again. */
  set(route: FakeAsanaFailableRoute, failure: FakeAsanaFailure | null): void {
    if (failure) this.active.set(route, failure);
    else this.active.delete(route);
  }

  /** The error to answer a request with (and record), or undefined to serve it. */
  answer(route: FakeAsanaFailableRoute): Response | undefined {
    const failure = this.active.get(route);
    if (!failure) return undefined;
    const { status, retryAfter } = failure;
    this.served[route].push(status);
    const response = json({ errors: [{ message: `fake Asana injected ${status}` }] }, status);
    if (retryAfter !== undefined) response.headers.set("retry-after", String(retryAfter));
    return response;
  }
}
