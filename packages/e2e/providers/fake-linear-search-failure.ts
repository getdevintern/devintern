/** Injected issue search failures for the fake Linear server. */

import { json } from "./fake-linear-json";

/** A way Linear fails an issue search. */
export type FakeLinearSearchFailure = "empty-403" | "graphql-errors" | "rate-limited";

/** How long an injected failure lasts and what its 429 asks the client to wait. */
export interface FakeLinearSearchFailureOptions {
  /** `Retry-After` header of a `rate-limited` answer. Defaults to `1`. */
  retryAfter?: string;
  /** Number of searches to fail before recovering. Unlimited by default. */
  answers?: number;
}

/** The failure one search is answered with. */
interface InjectedSearchFailure {
  kind: FakeLinearSearchFailure;
  retryAfter: string;
}

/** Which issue searches currently fail, and how. */
export class FakeLinearSearchFailures {
  private active:
    | (InjectedSearchFailure & { applies: (filter: unknown) => boolean; answers: number })
    | undefined;

  /**
   * Make searches whose filter `applies` fail, or recover with `undefined`.
   * Other operations keep working.
   */
  set(
    kind: FakeLinearSearchFailure | undefined,
    applies: (filter: unknown) => boolean = () => true,
    { retryAfter = "1", answers = Infinity }: FakeLinearSearchFailureOptions = {},
  ): void {
    this.active = kind === undefined ? undefined : { kind, applies, retryAfter, answers };
  }

  /** The failure to answer a search with, or undefined to answer normally. */
  for(filter: unknown): InjectedSearchFailure | undefined {
    const active = this.active;
    if (!active?.applies(filter)) return undefined;
    if (--active.answers <= 0) this.active = undefined;
    return { kind: active.kind, retryAfter: active.retryAfter };
  }
}

/** The wire response for one injected search failure. */
export function linearSearchFailure({ kind, retryAfter }: InjectedSearchFailure): Response {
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
        {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": retryAfter },
        },
      );
  }
}
