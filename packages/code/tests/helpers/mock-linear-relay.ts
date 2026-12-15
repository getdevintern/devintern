/** A local relay that only answers `GET /v1/capabilities`. */

import { resetLinearOAuthAvailability } from "../../src/lib/relay/linear-oauth-availability";
import { shortenRelayProbeTimeout } from "./short-relay-probe-timeout";

export type CapabilityMode = "available" | "disabled" | "older" | "timeout";

/** The three ways a relay reads as having no Linear sign-in. */
export const UNAVAILABLE_MODES = ["disabled", "older", "timeout"] as const;

export function startMockRelay(mode: CapabilityMode) {
  resetLinearOAuthAvailability();
  const requests: string[] = [];
  const probeTimeout = mode === "timeout" ? shortenRelayProbeTimeout() : undefined;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      requests.push(pathname);
      if (mode === "timeout") return new Promise<Response>(() => {});
      if (mode === "older" || pathname !== "/v1/capabilities") {
        return new Response("not found", { status: 404 });
      }
      return Response.json({ linearOAuth: mode === "available" });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => {
      void server.stop(true);
      probeTimeout?.mockRestore();
      resetLinearOAuthAvailability();
    },
  };
}
