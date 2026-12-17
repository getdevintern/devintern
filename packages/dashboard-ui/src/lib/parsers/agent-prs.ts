/** Parsers for the agent PR list, diff and discussion responses. */

import type {
  AgentPrLatestRun,
  AgentPrRecord,
  AgentPrsResponse,
  PrComment,
  PrDiffFile,
  PrDiffResponse,
  PrDiscussionResponse,
} from "@/lib/agent-prs";
import {
  bool,
  count,
  flag,
  isRecord,
  list,
  must,
  nullable,
  num,
  object,
  or,
  response,
  str,
  tag,
  text,
} from "@/lib/parse";
import type { Parser } from "@/lib/parse";
import { runOrigin, runStatus } from "./runs";

export const parseAgentPrsResponse = response(
  object<AgentPrsResponse>({
    prs: list(
      object<AgentPrRecord>({
        provider: str,
        instanceUrl: str,
        repo: text,
        prNumber: count,
        prUrl: must(str),
        branch: str,
        taskKey: str,
        ticketUrl: str,
        mergedAt: num,
        createdAt: count,
        updatedAt: count,
        latestRun: object<AgentPrLatestRun>({
          id: must(num),
          origin: runOrigin,
          status: runStatus,
          outcomeReason: str,
          startedAt: count,
          finishedAt: num,
        }),
      }),
    ),
  }),
);

type Available<T extends { available: boolean }> = Extract<T, { available: true }>;
type Unavailable<T extends { available: boolean }> = Extract<T, { available: false }>;

function byAvailability<T extends { available: boolean }>(
  available: Parser<Available<T> | undefined>,
  unavailable: Parser<Unavailable<T> | undefined>,
): Parser<Available<T> | Unavailable<T>> {
  return response((value) => {
    const state = isRecord(value) ? value.available : undefined;
    if (state === true) return available(value);
    if (state === false) return unavailable(value);
    return undefined;
  });
}

const unavailableShape = { available: () => false as const, prUrl: text, reason: text };

export const parsePrDiffResponse: Parser<PrDiffResponse> = byAvailability<PrDiffResponse>(
  object<Available<PrDiffResponse>>({
    available: () => true,
    prUrl: text,
    files: list(
      object<PrDiffFile>({
        path: must(str),
        oldPath: str,
        status: or(tag(), () => "modified"),
        additions: nullable(num),
        deletions: nullable(num),
        patch: str,
        omitted: tag(),
      }),
    ),
    totalFiles: nullable(num),
    moreFiles: flag,
  }),
  object<Unavailable<PrDiffResponse>>(unavailableShape),
);

export const parsePrDiscussionResponse: Parser<PrDiscussionResponse> =
  byAvailability<PrDiscussionResponse>(
    object<Available<PrDiscussionResponse>>({
      available: () => true,
      prUrl: text,
      description: nullable(str),
      descriptionTruncated: flag,
      comments: list(
        object<PrComment>({
          id: must(str),
          kind: or(tag(), () => "conversation"),
          author: text,
          createdAt: text,
          body: text,
          bodyTruncated: bool,
          path: str,
          line: num,
          outdated: bool,
          reviewState: tag(),
        }),
      ),
      commentsTruncated: flag,
      errors: list(str),
    }),
    object<Unavailable<PrDiscussionResponse>>(unavailableShape),
  );
