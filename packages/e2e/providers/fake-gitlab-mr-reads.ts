/**
 * The merge request reads of the dashboard's diff view, served by
 * `helpers/fake-gitlab-forge.ts` once a test sets its `reads`: paginated
 * `merge_requests/:iid/diffs` and `.../discussions` (`x-next-page`). The MR
 * itself, with its description, comes from the forge.
 */

/** Which read a {@link FakeGitlabMrReads.failures} entry breaks. */
export type FakeGitlabMrRead = "diffs" | "discussions";

export interface FakeGitlabMrReads {
  /** `diffs` entries, one array per page. */
  diffPages: unknown[][];
  /** `discussions` entries (`{ notes: [...] }`), one array per page. */
  discussionPages: unknown[][];
  /** Answer a read with this status and raw body instead. */
  failures?: Partial<Record<FakeGitlabMrRead, { status: number; body: string }>>;
}

/** Answer `merge_requests/:iid/(diffs|discussions)`, or `null` for any other route. */
export function serveMrRead(reads: FakeGitlabMrReads, url: URL, rest: string): Response | null {
  const match = /^\/merge_requests\/\d+\/(diffs|discussions)$/.exec(rest);
  if (!match) return null;
  const read = match[1] as FakeGitlabMrRead;
  const failure = reads.failures?.[read];
  if (failure) return new Response(failure.body, { status: failure.status });
  const pages = read === "diffs" ? reads.diffPages : reads.discussionPages;
  const page = Number(url.searchParams.get("page") ?? "1");
  return Response.json(pages[page - 1] ?? [], {
    headers: { "x-next-page": page < pages.length ? String(page + 1) : "" },
  });
}
