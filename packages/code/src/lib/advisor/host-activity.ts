/** What the code host says about a repository, as the advisor caches it. Numbers and flags only. */

import { z } from "zod";

import { PullHistorySchema } from "../code-host/pull-facts";

/** Null: unknown, because of missing credentials, an unsupported host, or a failed request. */
export const HostActivitySchema = z.object({
  ci: z.object({ failedCommits: z.number(), commits: z.number() }).nullable(),
  passedOnRerun: z.number().nullable(),
  reviews: z.object({ comments: z.number(), changes: z.number() }).nullable(),
  /** Whether the host's CLI is installed and signed in for runs in the repository. */
  cliReady: z.boolean().nullable(),
  /** DevIntern's own recent pull requests; absent when they could not be read. GitHub only. */
  pullRequests: PullHistorySchema.optional(),
});

export type HostActivity = z.infer<typeof HostActivitySchema>;

export const CI_WINDOW_DAYS = 14;
export const REVIEW_WINDOW_DAYS = 28;

export const MIN_FAILED_COMMITS = 3;
export const MIN_PASSED_ON_RERUN = 3;
/** The review-lessons pack only takes a lesson that at least two pull requests show. */
export const MIN_REVIEWS = { comments: 20, changes: 2 };
