/** Injected failures of the two requests a Trello poll tick makes, for `fake-trello.ts`. */

import { textResponse } from "./fake-auth";

/** `feed` is `GET /1/boards/:id/actions`; `search` is `GET /1/search`. */
export type FakeTrelloPollEndpoint = "feed" | "search";

/** Which poll requests currently fail. Every other endpoint keeps answering. */
export class FakeTrelloPollFailures {
  private readonly active = new Map<FakeTrelloPollEndpoint, number>();

  /**
   * Answer later `endpoint` requests with HTTP `status`, or normally again with
   * `undefined`. Failed requests are still recorded in `boardActionRequests`
   * and `searches`.
   */
  set(endpoint: FakeTrelloPollEndpoint, status: number | undefined): void {
    if (status === undefined) this.active.delete(endpoint);
    else this.active.set(endpoint, status);
  }

  /** The failure to answer with, or undefined to answer normally. */
  respond(endpoint: FakeTrelloPollEndpoint): Response | undefined {
    const status = this.active.get(endpoint);
    if (status === undefined) return undefined;
    return textResponse(`Fake Trello injected ${endpoint} failure`, status);
  }
}
