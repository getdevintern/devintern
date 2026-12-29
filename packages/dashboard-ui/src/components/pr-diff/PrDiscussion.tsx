import { RenderBoundary } from "@/components/RenderBoundary";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { PrComment, PrDiscussionResponse } from "@/lib/agent-prs";
import { MarkdownText } from "@/lib/markdown";
import { useHostRead } from "@/lib/use-host-read";

type AvailableDiscussion = Extract<PrDiscussionResponse, { available: true }>;

const REVIEW_LABELS: Record<NonNullable<PrComment["reviewState"]>, string> = {
  approved: "approved",
  changes_requested: "requested changes",
  commented: "reviewed",
  dismissed: "review dismissed",
};

/** More comments than this start collapsed, so the changes stay near the top. */
const OPEN_COMMENTS_LIMIT = 2;

/** Text from the code host, as sanitized markdown (no raw HTML; images are links). */
function Body({ text }: { text: string }) {
  return (
    <RenderBoundary key={text} fallback="Could not render this text.">
      <MarkdownText codeHost className="prd-markdown">
        {text}
      </MarkdownText>
    </RenderBoundary>
  );
}

function when(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function Comment({ comment }: { comment: PrComment }) {
  return (
    <li className="prd-comment">
      <p className="prd-comment-meta">
        <strong>{comment.author}</strong>
        {comment.reviewState ? <span>{REVIEW_LABELS[comment.reviewState]}</span> : null}
        <time dateTime={comment.createdAt}>{when(comment.createdAt)}</time>
        {comment.path ? (
          <code className="prd-comment-location">
            {comment.path}
            {comment.line ? `:${comment.line}` : ""}
          </code>
        ) : null}
        {comment.outdated ? <span className="subtle-text">outdated</span> : null}
      </p>
      {comment.body.trim() ? <Body text={comment.body} /> : null}
      {comment.bodyTruncated ? (
        <p className="subtle-text text-xs">Comment truncated. Read the rest on the code host.</p>
      ) : null}
    </li>
  );
}

function Discussion({ discussion }: { discussion: AvailableDiscussion }) {
  const { description, comments, errors } = discussion;
  const changeRequests = comments.filter(
    (comment) => comment.reviewState === "changes_requested",
  ).length;
  return (
    <>
      {errors.length > 0 ? (
        <div role="status" className="prd-notice">
          {errors.map((error) => (
            <p key={error}>{error}</p>
          ))}
        </div>
      ) : null}
      {description === null ? null : (
        <details className="prd-panel" aria-label="Description" open>
          <summary>Description</summary>
          <div className="prd-panel-body">
            {description.trim() ? (
              <Body text={description} />
            ) : (
              <p className="muted-text text-sm">No description provided.</p>
            )}
            {discussion.descriptionTruncated ? (
              <p className="subtle-text text-xs">
                Description truncated. Read the rest on the code host.
              </p>
            ) : null}
          </div>
        </details>
      )}
      <details
        className="prd-panel"
        aria-label="Comments"
        open={comments.length > 0 && comments.length <= OPEN_COMMENTS_LIMIT}
      >
        <summary>
          Comments ({comments.length}
          {discussion.commentsTruncated ? "+" : ""})
          {changeRequests > 0 ? (
            <Badge variant="warning" className="ml-2">
              Changes requested: {changeRequests}
            </Badge>
          ) : null}
        </summary>
        <div className="prd-panel-body">
          {discussion.commentsTruncated ? (
            <p role="status" className="subtle-text text-xs">
              This list is truncated: only the first {comments.length} comments are shown. Read the
              rest on the code host.
            </p>
          ) : null}
          {comments.length === 0 ? (
            <p className="muted-text text-sm">
              {errors.length > 0 ? "No comments could be shown." : "No comments."}
            </p>
          ) : (
            <ul>
              {comments.map((comment) => (
                <Comment key={comment.id} comment={comment} />
              ))}
            </ul>
          )}
        </div>
      </details>
    </>
  );
}

/**
 * The PR's description and comments, read on their own so a failure here never
 * hides the diff. Read-only: replying happens on the host.
 */
export function PrDiscussion({ url }: { url: string }) {
  const { state, retry } = useHostRead<PrDiscussionResponse>(url);
  if (state.status === "loading") {
    return (
      <p role="status" className="muted-text mb-3 text-sm">
        Loading description and comments…
      </p>
    );
  }
  if (state.status === "loaded") {
    // Why the PR cannot be read is already said by the diff below.
    return state.data.available ? <Discussion discussion={state.data} /> : null;
  }
  return (
    <div role="status" className="prd-notice flex flex-wrap items-center gap-3">
      <span>Could not load the description and comments. {state.error}</span>
      <Button size="sm" variant="outline" onClick={retry}>
        Retry comments
      </Button>
    </div>
  );
}
