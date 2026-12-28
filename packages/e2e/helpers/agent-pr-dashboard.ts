/**
 * Reads of the dashboard's `GET /api/agent-prs/{diff,discussion,summary}`, shared
 * by the GitHub and GitLab suites. Every response body is kept, so a test can
 * prove at the end that no credential or upstream text ever reached a browser.
 */

/** One dashboard answer. */
export interface AgentPrRead {
  status: number;
  body: Record<string, unknown>;
  allowOrigin: string | null;
}

export class AgentPrReader {
  /** Raw response bodies, oldest first. */
  readonly bodies: string[] = [];

  constructor(private readonly baseUrl: string) {}

  async get(
    view: "diff" | "discussion" | "summary",
    query: Record<string, string>,
    init: RequestInit = {},
  ): Promise<AgentPrRead> {
    const url = `${this.baseUrl}/api/agent-prs/${view}?${new URLSearchParams(query).toString()}`;
    const response = await fetch(url, { redirect: "manual", ...init });
    const text = await response.text();
    this.bodies.push(text);
    return {
      status: response.status,
      body: JSON.parse(text) as Record<string, unknown>,
      allowOrigin: response.headers.get("access-control-allow-origin"),
    };
  }
}
