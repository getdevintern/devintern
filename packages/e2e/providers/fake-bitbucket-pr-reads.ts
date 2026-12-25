/**
 * The pull request reads of the dashboard's diff view, served by
 * `providers/fake-bitbucket.ts` once a test sets its `reads`.
 *
 * As the public API docs describe, a pull request's `diffstat` and `diff`
 * redirect (302) to the repository-level routes, and `next` is an absolute URL
 * on the real API origin. The redirects are relative here, because `fetch`
 * follows them without going through the redirect preload again.
 */

const API_URL = "https://api.bitbucket.org";
const DIFF_SPEC = "e2e-head..e2e-base";

/** Which read a {@link FakeBitbucketPrReads.failures} entry breaks. */
export type FakeBitbucketPrRead = "pull" | "diffstat" | "diff" | "comments";

export interface FakeBitbucketPrReads {
  description: string;
  /** `diffstat` entries, one array per page. */
  diffstatPages: unknown[][];
  /** Body of the raw `diff`. */
  rawDiff: string;
  /** Comments, one array per page. */
  commentPages: unknown[][];
  /** Origin of the `next` URLs instead of the real API's. */
  nextOrigin?: string;
  /** Answer a read with this status and raw body instead. */
  failures?: Partial<Record<FakeBitbucketPrRead, { status: number; body: string }>>;
}

/**
 * Answer a read of pull request `id`, or `null` for any other route.
 *
 * @param repoRoute - `/2.0/repositories/:workspace/:repo`
 */
export function serveBitbucketPrRead(
  reads: FakeBitbucketPrReads,
  url: URL,
  repoRoute: string,
  id: number,
): Response | null {
  const pull = `${repoRoute}/pullrequests/${id}`;
  const answer = (read: FakeBitbucketPrRead, body: () => Response): Response => {
    const failure = reads.failures?.[read];
    return failure ? new Response(failure.body, { status: failure.status }) : body();
  };
  const redirect = (kind: string) =>
    new Response(null, {
      status: 302,
      headers: { Location: `${repoRoute}/${kind}/${DIFF_SPEC}${url.search}` },
    });
  const paged = (pages: unknown[][]): Response => {
    const page = Number(url.searchParams.get("page") ?? "1");
    const next = new URL(url.pathname + url.search, reads.nextOrigin ?? API_URL);
    next.searchParams.set("page", String(page + 1));
    return Response.json({
      size: pages.flat().length,
      page,
      values: pages[page - 1] ?? [],
      ...(page < pages.length ? { next: next.href } : {}),
    });
  };

  switch (url.pathname) {
    case pull:
      return answer("pull", () => Response.json({ id, description: reads.description }));
    case `${pull}/comments`:
      return answer("comments", () => paged(reads.commentPages));
    case `${pull}/diffstat`:
      return answer("diffstat", () => redirect("diffstat"));
    case `${pull}/diff`:
      return answer("diff", () => redirect("diff"));
    case `${repoRoute}/diffstat/${DIFF_SPEC}`:
      return paged(reads.diffstatPages);
    case `${repoRoute}/diff/${DIFF_SPEC}`:
      return new Response(reads.rawDiff, { headers: { "content-type": "text/plain" } });
    default:
      return null;
  }
}
