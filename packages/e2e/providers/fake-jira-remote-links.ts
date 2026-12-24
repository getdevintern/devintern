/** Remote (web) links of the fake Jira server (`fake-jira.ts`). */

interface LinkableIssue {
  updated: string;
}

export class FakeJiraRemoteLinks {
  /** Link objects by `globalId`, per issue key. */
  private readonly byIssue = new Map<string, Map<string, unknown>>();

  constructor(
    private readonly findIssue: (key: string) => LinkableIssue | undefined,
    private readonly timestamp: () => string,
  ) {}

  /** `object` of each remote link on the issue. */
  of(key: string): unknown[] {
    return [...(this.byIssue.get(key.toUpperCase())?.values() ?? [])];
  }

  /**
   * `POST /rest/api/3/issue/{key}/remotelink`: upsert by `globalId`, as Jira
   * does. Stamps `updated`, so a test sees a worker that would re-run its own
   * write.
   *
   * @returns `undefined` for any other request
   */
  route(request: Request): Promise<Response> | undefined {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const key = path.match(/^\/rest\/api\/3\/issue\/([^/]+)\/remotelink$/)?.[1]?.toUpperCase();
    const issue = key ? this.findIssue(key) : undefined;
    if (!key || !issue || request.method !== "POST") return undefined;
    return request.json().then((body) => {
      const { globalId, object } = body as { globalId?: string; object?: unknown };
      const links = this.byIssue.get(key) ?? new Map<string, unknown>();
      this.byIssue.set(key, links.set(String(globalId), object));
      issue.updated = this.timestamp();
      return Response.json({ id: links.size }, { status: 201 });
    });
  }
}
