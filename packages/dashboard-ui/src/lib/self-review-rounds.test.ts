import { expect, test } from "bun:test";

import type { TaskArtifactFile } from "@/lib/api";
import {
  roundArtifacts,
  roundsFromFeedbackArtifacts,
  roundsFromStageDetail,
  roundsFromSummaryArtifact,
} from "./self-review-rounds";

const finding = (priority: string, issue: string) => ({
  priority,
  category: "bug",
  file: "src/a.ts",
  line: "4",
  issue,
});

test("reads rounds recorded on the stage detail and marks the last one final", () => {
  const rounds = roundsFromStageDetail(
    JSON.stringify({
      iterations: 1,
      success: true,
      rounds: [
        {
          iteration: 1,
          commitSha: "a".repeat(40),
          approved: false,
          summary: "One bug.",
          blocking: 1,
          total: 2,
          items: [finding("high", "Drops errors."), finding("low", "Rename.")],
          fixed: 1,
          fixSummary: "Handled the error.",
        },
        { iteration: 2, approved: true, summary: "Fine.", blocking: 0, total: 1, items: [] },
      ],
      finalFeedback: { summary: "Fine.", items: [finding("info", "Consider a comment.")] },
    }),
  );
  expect(rounds?.map((round) => [round.iteration, round.final])).toEqual([
    [1, false],
    [2, true],
  ]);
  expect(rounds?.[0]).toMatchObject({ blocking: 1, total: 2, fixed: 1 });
  expect(rounds?.[0]?.fixSummary).toBe("Handled the error.");
  // A bounded record dropped the last round's findings; finalFeedback has them.
  expect(rounds?.[1]?.items.map((item) => item.issue)).toEqual(["Consider a comment."]);
});

test("older stage records without per-round detail have no recorded rounds", () => {
  expect(
    roundsFromStageDetail(
      JSON.stringify({ iterations: 2, rounds: [{ iteration: 1, commitSha: "a".repeat(40) }] }),
    ),
  ).toBeUndefined();
  expect(roundsFromStageDetail(JSON.stringify({ iterations: 2 }))).toBeUndefined();
  expect(roundsFromStageDetail("not json")).toBeUndefined();
});

test("rebuilds rounds from the loop summary artifact, with fix reports", () => {
  const rounds = roundsFromSummaryArtifact(
    JSON.stringify({
      unresolved: [],
      history: [
        {
          iteration: 1,
          feedback: { summary: "Two bugs.", approved: false, items: [finding("high", "A")] },
          addressed: [finding("high", "A")],
          fixSummary: "Fixed A.",
        },
        {
          iteration: 2,
          feedback: { summary: "Approved.", approved: true, items: [finding("low", "B")] },
          addressed: [],
        },
      ],
    }),
  );
  expect(rounds).toHaveLength(2);
  expect(rounds?.[0]).toMatchObject({
    blocking: 1,
    fixed: 1,
    fixSummary: "Fixed A.",
    final: false,
  });
  expect(rounds?.[1]).toMatchObject({ blocking: 0, total: 1, final: true });
  expect(rounds?.[1]?.fixed).toBeUndefined();
});

test("rebuilds rounds from per-review feedback artifacts in iteration order", () => {
  const rounds = roundsFromFeedbackArtifacts([
    { iteration: 2, content: JSON.stringify({ summary: "OK", approved: true, items: [] }) },
    {
      iteration: 1,
      content: JSON.stringify({ summary: "Bug", approved: false, items: [finding("high", "A")] }),
    },
    { iteration: 3, content: null },
  ]);
  expect(rounds?.map((round) => [round.iteration, round.total, round.final])).toEqual([
    [1, 1, false],
    [2, 0, true],
  ]);
});

function artifact(overrides: Partial<TaskArtifactFile>): TaskArtifactFile {
  return {
    id: "id",
    key: "auto-review",
    name: "file.json",
    title: "t",
    kind: "verification",
    mediaType: "application/json",
    step: "auto_review",
    iteration: 1,
    createdAt: 0,
    size: 1,
    available: true,
    ...overrides,
  };
}

test("picks the latest summary and the latest execution's feedback files", () => {
  const source = roundArtifacts([
    artifact({ id: "s1", createdAt: 1 }),
    artifact({ id: "s2", createdAt: 2 }),
    artifact({ id: "old-1", key: "auto-review-feedback-1", iteration: 1 }),
    artifact({ id: "new-2", key: "auto-review-feedback-2", iteration: 2 }),
    artifact({ id: "new-1", key: "auto-review-feedback-1", iteration: 2 }),
    artifact({ id: "gone", key: "auto-review-feedback-3", iteration: 2, available: false }),
    artifact({ id: "prompt", key: "auto-review-prompt-1", iteration: 2 }),
  ]);
  expect(source).toEqual({
    summaryId: "s2",
    feedback: [
      { iteration: 1, id: "new-1" },
      { iteration: 2, id: "new-2" },
    ],
  });
  expect(roundArtifacts([artifact({ key: "verification" })])).toBeUndefined();
});
