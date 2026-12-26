/** A loopback relay that only answers `GET /v1/capabilities`. */

export interface CapabilitiesRelay {
  url: string;
  cleanup(): Promise<void>;
}

/**
 * `linearOAuth: null` is an older relay without the route (404). `jiraOAuth`
 * is the Jira sign-in flag and follows `linearOAuth` unless given. The third
 * flag advertises `githubUserTokens` for "Sign in with GitHub".
 */
export function startCapabilitiesRelay(
  linearOAuth: boolean | null,
  jiraOAuth: boolean | null = linearOAuth,
  githubUserTokens?: boolean,
): CapabilitiesRelay {
  const hasCapabilities =
    linearOAuth !== null || jiraOAuth !== null || githubUserTokens !== undefined;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) =>
      hasCapabilities && new URL(request.url).pathname === "/v1/capabilities"
        ? Response.json({
            ...(linearOAuth === null ? {} : { linearOAuth }),
            ...(jiraOAuth === null ? {} : { jiraOAuth }),
            ...(githubUserTokens === undefined ? {} : { githubUserTokens }),
          })
        : new Response("not found", { status: 404 }),
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    cleanup: async () => {
      await server.stop(true);
    },
  };
}
