/**
 * {@link FakeGitHubWorkerPulls} plus what the dashboard's PR diff view reads:
 * a paginated `GET pulls/:n/files` with patches, and the description,
 * conversation comments, reviews and line comments of the same PR.
 *
 * Nothing changes until a test sets {@link FakeGitHubPrDiffPulls.view}, so the
 * worker run that opens the PR sees the plain fake. Set it only once the
 * worker has stopped: its review poller would otherwise treat the seeded
 * reviews as feedback to address.
 */

import { FakeGitHubWorkerPulls } from "./fake-github-worker-pulls";

/** One entry of `GET pulls/:n/files`, as GitHub sends it. */
export interface FakeGitHubDiffFile {
  filename: string;
  previous_filename?: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  patch?: string;
}

/** What the dashboard reads for the PR. */
export interface FakeGitHubPrView {
  files: FakeGitHubDiffFile[];
  /** Conversation comments, one array per page (linked with `rel="next"`). */
  commentPages: unknown[][];
  reviews: unknown[];
  lineComments: unknown[];
}

/** Which dashboard read a {@link FakeGitHubPrDiffPulls.failures} entry breaks. */
export type FakeGitHubRead = "files" | "comments";

export class FakeGitHubPrDiffPulls extends FakeGitHubWorkerPulls {
  view: FakeGitHubPrView | undefined;
  /** Answer a read with this status and raw body instead of the view. */
  readonly failures = new Map<FakeGitHubRead, { status: number; body: string }>();

  protected override extraRoute(
    request: Request,
    rest: string,
    body: unknown,
  ): Response | undefined {
    return this.viewRoute(request, rest) ?? super.extraRoute(request, rest, body);
  }

  private viewRoute(request: Request, rest: string): Response | undefined {
    const view = this.view;
    if (!view || request.method !== "GET") return undefined;
    const url = new URL(request.url);
    const page = Number(url.searchParams.get("page") ?? "1");
    const pull = `/pulls/${this.number}`;
    if (rest === pull) {
      return Response.json({
        number: this.number,
        body: this.created?.body ?? null,
        changed_files: view.files.length,
      });
    }
    if (rest === `${pull}/files`) {
      const size = Number(url.searchParams.get("per_page") ?? "30");
      return (
        this.failure("files") ?? Response.json(view.files.slice((page - 1) * size, page * size))
      );
    }
    if (rest === `/issues/${this.number}/comments`) {
      const next = `<https://api.github.com/repos/${this.slug}${rest}?page=${page + 1}>; rel="next"`;
      return (
        this.failure("comments") ??
        Response.json(view.commentPages[page - 1] ?? [], {
          headers: page < view.commentPages.length ? { link: next } : {},
        })
      );
    }
    if (rest === `${pull}/reviews`) return Response.json(view.reviews);
    if (rest === `${pull}/comments`) return Response.json(view.lineComments);
    return undefined;
  }

  private failure(read: FakeGitHubRead): Response | undefined {
    const failure = this.failures.get(read);
    return failure && new Response(failure.body, { status: failure.status });
  }
}
