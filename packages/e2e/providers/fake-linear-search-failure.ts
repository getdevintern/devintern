/** Injected issue search failures for the fake Linear server. */

import { json } from "./fake-linear-json";

/** A way Linear fails an issue search. */
export type FakeLinearSearchFailure = "empty-403" | "graphql-errors" | "rate-limited";

/** Which issue searches currently fail, and how. */
export class FakeLinearSearchFailures {
  private active:
    | { kind: FakeLinearSearchFailure; applies: (filter: unknown) => boolean }
    | undefined;

  /**
   * Make searches whose filter `applies` fail, or recover with `undefined`.
   * Other operations keep working.
   */
  set(
    kind: FakeLinearSearchFailure | undefined,
    applies: (filter: unknown) => boolean = () => true,
  ): void {
    this.active = kind === undefined ? undefined : { kind, applies };
  }

  /** The failure to answer a search with, or undefined to answer normally. */
  for(filter: unknown): FakeLinearSearchFailure | undefined {
    return this.active?.applies(filter) ? this.active.kind : undefined;
  }
}

/** The wire response for one injected search failure. */
export function linearSearchFailure(kind: FakeLinearSearchFailure): Response {
  switch (kind) {
    case "empty-403": // a proxy or firewall in front of Linear: no body at all
      return new Response(null, { status: 403 });
    case "graphql-errors": // HTTP 200, `data: null`, `errors`
      return json({
        data: null,
        errors: [
          {
            message: "fake Linear search resolver unavailable",
            extensions: { code: "INTERNAL_SERVER_ERROR" },
          },
        ],
      });
    case "rate-limited": // https://linear.app/developers/rate-limiting
      return new Response(
        JSON.stringify({
          errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }],
        }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } },
      );
  }
}
