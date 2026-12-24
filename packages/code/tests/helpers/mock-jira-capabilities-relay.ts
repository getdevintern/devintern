/** A local relay that only answers `GET /v1/capabilities`, with or without `jiraOAuth`. */

import { resetJiraOAuthAvailability } from "../../src/lib/relay/jira-oauth-availability";
import { shortenRelayProbeTimeout } from "./short-relay-probe-timeout";

export type JiraCapabilityMode = "available" | "disabled" | "older" | "timeout";

/** The three ways a relay reads as having no Jira sign-in. */
export const JIRA_UNAVAILABLE_MODES = ["disabled", "older", "timeout"] as const;

export function startMockJiraCapabilitiesRelay(mode: JiraCapabilityMode) {
  resetJiraOAuthAvailability();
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
      return Response.json({ jiraOAuth: mode === "available" });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => {
      void server.stop(true);
      probeTimeout?.mockRestore();
      resetJiraOAuthAvailability();
    },
  };
}
