import { expect, test } from "bun:test";

import type { RunStageRecord } from "@/lib/api";
import {
  verificationDrift,
  verificationDriftNote,
  verifiedCommitSha,
} from "@/lib/run-verification";

const VERIFIED = "393ffda60123456789abcdef0123456789abcdef";
const HEAD = "06f893b611111111111111111111111111111111";

function stage(overrides: Partial<RunStageRecord>): RunStageRecord {
  return {
    id: 1,
    runId: 1,
    stage: "verify",
    status: "succeeded",
    createdAt: 0,
    ...overrides,
  };
}

function approvedVerify(commitSha: string): RunStageRecord {
  return stage({ detail: JSON.stringify({ approved: true, summary: "Tests pass.", commitSha }) });
}

function delivery(
  commitSha: string,
  commitsAfterVerify?: number,
  historyRewritten?: boolean,
): RunStageRecord {
  return stage({
    id: 3,
    stage: "delivery",
    detail: JSON.stringify({
      commitSha,
      ...(commitsAfterVerify === undefined ? {} : { commitsAfterVerify }),
      ...(historyRewritten ? { historyRewritten: true } : {}),
    }),
  });
}

function reviewStage(commitSha: string, rounds: Array<{ iteration: number; commitSha: string }>) {
  return stage({
    id: 2,
    stage: "auto_review",
    detail: JSON.stringify({ iterations: rounds.length - 1, success: true, commitSha, rounds }),
  });
}

test("uses the latest verify stage's approved commit", () => {
  expect(verifiedCommitSha([approvedVerify(VERIFIED)])).toBe(VERIFIED);
  expect(
    verifiedCommitSha([
      approvedVerify(VERIFIED),
      stage({ detail: JSON.stringify({ approved: false, commitSha: HEAD }) }),
    ]),
  ).toBeUndefined();
});

test("detects that verification approved a commit other than the delivered head", () => {
  const drift = verificationDrift([
    approvedVerify(VERIFIED),
    reviewStage(HEAD, [
      { iteration: 1, commitSha: VERIFIED },
      { iteration: 2, commitSha: HEAD },
    ]),
    delivery(HEAD, 2),
  ]);

  expect(drift).toEqual({
    verifiedSha: VERIFIED,
    headSha: HEAD,
    commitsAfter: 2,
    reviewedRound: 2,
  });
});

test("returns no drift when verification matched the delivered head", () => {
  expect(verificationDrift([approvedVerify(HEAD), delivery(HEAD)])).toBeUndefined();
});

test("old records without SHAs produce no drift note", () => {
  expect(
    verificationDrift([stage({ detail: JSON.stringify({ approved: true }) })]),
  ).toBeUndefined();
  expect(verificationDrift([stage({ detail: "plain text" })])).toBeUndefined();
});

test("a delivery with a different head but no recorded round still reports the gap", () => {
  expect(verificationDrift([approvedVerify(VERIFIED), delivery(HEAD)])).toEqual({
    verifiedSha: VERIFIED,
    headSha: HEAD,
  });
});

test("drift note names the verified commit, commit count, and reviewing round", () => {
  expect(
    verificationDriftNote({
      verifiedSha: VERIFIED,
      headSha: HEAD,
      commitsAfter: 2,
      reviewedRound: 3,
    }),
  ).toBe(
    "Verified at 393ffda6; 2 commits added after verification (reviewed by self-review round 3)",
  );
  expect(verificationDriftNote({ verifiedSha: VERIFIED, headSha: HEAD, commitsAfter: 1 })).toBe(
    "Verified at 393ffda6; 1 commit added after verification",
  );
  expect(verificationDriftNote({ verifiedSha: VERIFIED, headSha: HEAD })).toBe(
    "Verified at 393ffda6; commits were added after verification",
  );
});

test("a rewritten head reports changed history instead of an added-commit count", () => {
  const drift = verificationDrift([approvedVerify(VERIFIED), delivery(HEAD, undefined, true)]);
  expect(drift).toEqual({
    verifiedSha: VERIFIED,
    headSha: HEAD,
    historyRewritten: true,
  });
  expect(verificationDriftNote(drift!)).toBe(
    "Verified at 393ffda6; head history changed after verification",
  );
});
