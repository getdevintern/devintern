/**
 * Loopback front that makes {@link FakeGitLabIssues} (tracker) and
 * {@link FakeGitlabForge} (code host) look like one GitLab instance.
 *
 * The code host reuses the tracker's `GITLAB_TOKEN` only when the tracker
 * `GITLAB_BASE_URL` and the code-host instance URL normalize to the same
 * origin (`code-host/shared.ts`). The two fakes are separate servers, so this
 * front gives them one origin, following `gitlab-forge-proxy.ts`:
 *
 * - `/api/v4/projects/<tracker project>/issues…` and `…/labels` go to the
 *   issues fake;
 * - every other request (MR creation, `/version`, `/user`, the code-host
 *   project) goes to the forge.
 *
 * JSON bodies have both upstream base URLs rewritten to the front's, so
 * `web_url` values agree with the configured instance. Only method, path, and
 * target are logged; no header or body is stored.
 */

/** One request the front forwarded. */
export interface FrontRequest {
  method: string;
  path: string;
  target: "issues" | "forge";
}

export interface GitlabInstanceFrontOptions {
  /** Base URL of the running issues fake. */
  issuesUrl: string;
  /** Base URL of the running forge. */
  forgeUrl: string;
  /** Tracker project path (`group/repo`); its issue and label routes go to the issues fake. */
  trackerProjectPath: string;
}

export class GitlabInstanceFront {
  readonly requests: FrontRequest[] = [];
  readonly baseUrl: string;
  private readonly server: ReturnType<typeof Bun.serve>;
  private readonly options: GitlabInstanceFrontOptions;
  private readonly trackerPrefix: string;

  constructor(options: GitlabInstanceFrontOptions) {
    this.options = options;
    this.trackerPrefix = `/api/v4/projects/${encodeURIComponent(options.trackerProjectPath)}`;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
    const port = this.server.port;
    if (port === undefined || port === 0) {
      this.server.stop(true);
      throw new Error("GitLab instance front did not receive a loopback port");
    }
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  /** Rewrite an upstream URL (for example a forge `web_url`) to the front's origin. */
  rewrite(text: string): string {
    return text
      .split(this.options.forgeUrl)
      .join(this.baseUrl)
      .split(this.options.issuesUrl)
      .join(this.baseUrl);
  }

  stop(): void {
    this.server.stop(true);
  }

  private isTrackerPath(pathname: string): boolean {
    const rest = pathname.startsWith(`${this.trackerPrefix}/`)
      ? pathname.slice(this.trackerPrefix.length)
      : undefined;
    return rest !== undefined && (rest === "/labels" || /^\/issues(?:\/|$)/.test(rest));
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const target = this.isTrackerPath(url.pathname) ? "issues" : "forge";
    this.requests.push({ method: request.method, path: url.pathname, target });
    const upstreamBase = target === "issues" ? this.options.issuesUrl : this.options.forgeUrl;
    const headers = new Headers(request.headers);
    headers.delete("host");
    const body =
      request.method === "GET" || request.method === "HEAD" ? undefined : await request.text();
    const upstream = await fetch(`${upstreamBase}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body,
    });
    const text = await upstream.text();
    const responseHeaders = new Headers();
    for (const name of ["content-type", "x-total", "x-next-page", "x-total-pages"]) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    return new Response(this.rewrite(text), { status: upstream.status, headers: responseHeaders });
  }
}
