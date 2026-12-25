/** Outcome of each review comment: prompt ids, block parsing, and the wording of the replies. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { cleanAgentReply } from "../src/lib/review/agent-text";
import {
  CONFIDENTIAL_REPLY,
  FEEDBACK_REPLY_MARKER,
  dashboardOutcome,
  feedbackOutcomeInstructions,
  isChanged,
  listFeedbackItems,
  outcomeReason,
  renderReplies,
  renderUnstructuredReply,
  resolveFeedback,
  resultsToAnswer,
} from "../src/lib/review/feedback-outcomes";
import type { FeedbackResolution } from "../src/lib/review/feedback-outcomes";
import { formatReviewPrompt } from "../src/lib/review/formatter";
import { isWorkerComment } from "../src/lib/review/mention-trigger";
import type { ProcessedReviewFeedback } from "../src/types/github-webhooks";

const FEEDBACK: ProcessedReviewFeedback = {
  prNumber: 7,
  prTitle: "Add flag",
  repository: "acme/widgets",
  branch: "feature",
  reviewer: "alice",
  reviewState: "changes_requested",
  reviewBody: "Why is this off by default?",
  reviewBodyId: 90,
  comments: [
    {
      id: 11,
      path: "a.ts",
      line: 3,
      side: "RIGHT",
      diffHunk: "@@",
      body: "Rename this",
      reviewer: "alice",
      isReply: false,
    },
    {
      id: 12,
      path: "b.ts",
      line: 4,
      side: "RIGHT",
      diffHunk: "@@",
      body: "Use a class",
      reviewer: "alice",
      isReply: false,
    },
  ],
  conversationComments: [
    { id: 21, body: "Is it documented?", author: "bob", createdAt: "2026-12-01T00:00:00Z" },
  ],
};

const block = (items: unknown): string =>
  `<!-- devintern:feedback:start -->\n${JSON.stringify({ items })}\n<!-- devintern:feedback:end -->`;

const resolve = (
  stdout: string | undefined,
  options: { codeChanged?: boolean; confidential?: boolean; feedback?: typeof FEEDBACK } = {},
): FeedbackResolution =>
  resolveFeedback({
    feedback: options.feedback ?? FEEDBACK,
    stdout,
    codeChanged: options.codeChanged ?? false,
    confidential: options.confidential ?? false,
  });

const outcomes = (resolution: FeedbackResolution) =>
  resolution.kind === "itemized"
    ? Object.fromEntries(resolution.results.map(({ item, outcome }) => [item.id, outcome]))
    : undefined;

describe("feedback ids and prompt", () => {
  test("every pending comment gets an id, in a stable order", () => {
    expect(
      listFeedbackItems(FEEDBACK).map(({ id, kind, sourceId }) => [id, kind, sourceId]),
    ).toEqual([
      ["F1", "review_body", 90],
      ["F2", "review", 11],
      ["F3", "review", 12],
      ["F4", "conversation", 21],
    ]);
  });

  test("a review body handled earlier gets no id", () => {
    const items = listFeedbackItems({ ...FEEDBACK, reviewBodyId: undefined });
    expect(items.map((item) => item.kind)).toEqual(["review", "review", "conversation"]);
  });

  test("the prompt names each id and asks for the block", () => {
    const prompt = formatReviewPrompt(FEEDBACK);
    for (const id of ["F1", "F2", "F3", "F4"]) expect(prompt).toContain(`\`${id}\``);
    expect(prompt).toContain(feedbackOutcomeInstructions(listFeedbackItems(FEEDBACK)));
    expect(prompt).toContain("F1, F2, F3, F4");
  });

  test("the prompt carries the earlier messages of a thread", () => {
    const [first, second] = FEEDBACK.comments;
    const prompt = formatReviewPrompt({
      ...FEEDBACK,
      comments: [
        { ...first!, thread: [{ id: 5, author: "devbot", body: "Kept for compatibility" }] },
        second!,
      ],
    });
    expect(prompt).toContain("Kept for compatibility");
    expect(prompt).toContain("devbot");
  });
});

describe("resolveFeedback", () => {
  test("reads one outcome per id and ignores unknown ids, outcomes and fields", () => {
    const resolution = resolve(
      `Done.\n${block([
        { id: "F1", outcome: "answered", reply: "Safety, see a.ts:3", extra: 1 },
        { id: "F2", outcome: "changed", reply: "renamed" },
        { id: "F3", outcome: "declined", reply: "A function is enough" },
        { id: "F4", outcome: "needs_input", reply: "Which page?" },
        { id: "F9", outcome: "answered", reply: "ghost" },
        { id: "F2", outcome: "exploded" },
        "nonsense",
      ])}`,
      { codeChanged: true },
    );
    expect(outcomes(resolution)).toEqual({
      F1: "answered",
      F2: "changed",
      F3: "declined",
      F4: "needs_input",
    });
    expect(resultsToAnswer(resolution).map((result) => result.reply)).toEqual([
      "Safety, see a.ts:3",
      "A function is enough",
      "Which page?",
    ]);
    expect(isChanged(resolution, "review", 11)).toBe(true);
    expect(isChanged(resolution, "review", 12)).toBe(false);
  });

  test("the last usable block wins, also inside a code fence or without an end marker", () => {
    const first = block([{ id: "F1", outcome: "answered", reply: "old" }]);
    const last = block([{ id: "F1", outcome: "answered", reply: "new" }]);
    for (const stdout of [
      `${first}\n${last}`,
      `${first}\n\`\`\`json\n${last}\n\`\`\``,
      `${first}\n${last.replace("<!-- devintern:feedback:end -->", "")}`,
      `${last}\n${block([{ id: "F77", outcome: "answered", reply: "x" }])}`,
    ]) {
      expect(resultsToAnswer(resolve(stdout))[0]?.reply).toBe("new");
    }
  });

  test.each([
    ["missing", "I looked at it and it is fine."],
    [
      "malformed",
      "I looked at it and it is fine.\n<!-- devintern:feedback:start -->\n{oops\n<!-- devintern:feedback:end -->",
    ],
    ["empty", `I looked at it and it is fine.\n${block([])}`],
    [
      "about other ids only",
      `I looked at it and it is fine.\n${block([{ id: "F8", outcome: "answered" }])}`,
    ],
  ])("a %s block without a change falls back to the final answer", (_name, stdout) => {
    const resolution = resolve(stdout);
    expect(resolution.kind).toBe("unstructured");
    expect(resultsToAnswer(resolution)).toEqual([]);
    expect(renderUnstructuredReply(resolution)).toBe(
      `No change made. I looked at it and it is fine.\n\n${FEEDBACK_REPLY_MARKER}`,
    );
    expect(outcomeReason(resolution)).toBe("agent made no changes");
  });

  test("a missing block with a change counts everything as changed and says nothing", () => {
    const resolution = resolve("Renamed it.", { codeChanged: true });
    expect(isChanged(resolution, "review", 12)).toBe(true);
    expect(isChanged(resolution, "conversation", 21)).toBe(true);
    expect(renderUnstructuredReply(resolution)).toBeUndefined();
    expect(outcomeReason(resolution)).toBeUndefined();
  });

  test("a partial block: skipped items are changed with a commit, unexplained without", () => {
    const stdout = block([{ id: "F1", outcome: "answered", reply: "Safety" }]);
    expect(outcomes(resolve(stdout, { codeChanged: true }))).toMatchObject({
      F1: "answered",
      F2: "changed",
    });
    const unchanged = resolve(stdout);
    expect(outcomes(unchanged)).toMatchObject({ F1: "answered", F2: "unreported" });
    expect(renderReplies(resultsToAnswer(unchanged), false)).toContain(
      "The agent gave no explanation for this comment.",
    );
  });

  test("a change claimed without a commit is not believed; the other outcomes stand", () => {
    const resolution = resolve(
      block([
        { id: "F1", outcome: "changed" },
        { id: "F2", outcome: "answered", reply: "Lookups by id." },
        { id: "F3", outcome: "declined", reply: "A function is enough" },
      ]),
    );
    expect(outcomes(resolution)).toEqual({
      F1: "uncommitted",
      F2: "answered",
      F3: "declined",
      F4: "unreported",
    });
    expect(isChanged(resolution, "review_body", 90)).toBe(false);
    const [claimed, answered] = resultsToAnswer(resolution);
    expect(renderReplies([claimed!, answered!], false)).toBe(
      [
        "> Why is this off by default?",
        "No change made: the agent reported a change, but this run has no commit for it.",
        "> Rename this",
        "No change made. Lookups by id.",
        FEEDBACK_REPLY_MARKER,
      ].join("\n\n"),
    );
    expect(outcomeReason(resolution)).toBe(
      "made no commit for 1 comment, answered 1, declined 1, did not explain 1, no code change",
    );
  });

  test("a block of false claims only falls back to the final answer, when there is one", () => {
    const claims = block([{ id: "F1", outcome: "changed" }]);
    expect(resolve(`Could not commit.\n${claims}`)).toMatchObject({
      kind: "unstructured",
      answer: "Could not commit.",
    });
    expect(outcomes(resolve(claims))).toMatchObject({ F1: "uncommitted", F2: "unreported" });
  });

  test("no output at all still gives the reviewer an answer", () => {
    for (const stdout of [undefined, "", "\n \n"]) {
      expect(renderUnstructuredReply(resolve(stdout))).toContain(
        "No change made. The agent made no changes and gave no explanation.",
      );
    }
  });
});

describe("replies", () => {
  const stdout = block([
    { id: "F1", outcome: "answered", reply: "Safety, see a.ts:3" },
    { id: "F2", outcome: "declined", reply: "The name is public API" },
    { id: "F3", outcome: "needs_input", reply: "Which base class?" },
    { id: "F4", outcome: "answered" },
  ]);

  test("a thread reply carries only the answer; elsewhere each answer follows a quote", () => {
    const [answered, declined, question, bare] = resultsToAnswer(resolve(stdout));
    expect(renderReplies([declined!], false, { inThread: true })).toBe(
      `No change made: the agent decided against this suggestion. The name is public API\n\n${FEEDBACK_REPLY_MARKER}`,
    );
    expect(renderReplies([answered!, question!, bare!], false)).toBe(
      [
        "> Why is this off by default?",
        "No change made. Safety, see a.ts:3",
        "> Use a class",
        "No change made yet: the agent needs more information. Which base class?",
        "> Is it documented?",
        "No change made. The agent gave no explanation for this comment.",
        FEEDBACK_REPLY_MARKER,
      ].join("\n\n"),
    );
  });

  test("every kind of reply is recognised as the worker's own", () => {
    const itemized = resolve(stdout);
    for (const body of [
      renderReplies(resultsToAnswer(itemized), false),
      renderReplies(resultsToAnswer(itemized), true),
      renderUnstructuredReply(resolve("text")),
      renderUnstructuredReply(resolve("text", { confidential: true })),
    ]) {
      expect(isWorkerComment(body)).toBe(true);
    }
  });

  test("a long comment is quoted by its start, on one line and without live mentions", () => {
    const body = `<!-- hidden -->@devintern-ai why\n\n${"word ".repeat(100)}`;
    const feedback = { ...FEEDBACK, comments: [], conversationComments: [], reviewBody: body };
    const results = resultsToAnswer(
      resolve(block([{ id: "F1", outcome: "answered", reply: "ok" }]), { feedback }),
    );
    const quote = renderReplies(results, false).split("\n")[0]!;
    expect(quote).toStartWith("> @\u200bdevintern-ai why word");
    expect(quote).toEndWith("…");
    expect(quote.length).toBeLessThan(210);
    expect(quote).not.toContain("hidden");
  });

  test("agent text is cleaned: secrets, mentions, markers, control sequences, commands", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const reply = `\u001b[31mAsk @carol\u001b[0m ${token} <!-- devintern:feedback-reply -->\n/merge\nsee /src/a.ts`;
    const [result] = resultsToAnswer(resolve(block([{ id: "F1", outcome: "answered", reply }])));
    const body = renderReplies([result!], false);
    expect(body).not.toContain("\u001b");
    expect(body).not.toContain(token);
    expect(body).not.toContain("@carol");
    expect(body.split("<!--")).toHaveLength(2);
    expect(body).not.toMatch(/^\/merge/m);
    expect(body).toContain("see /src/a.ts");
  });

  test("an open code fence cannot swallow the next answer", () => {
    const resolution = resolve(
      block([
        { id: "F1", outcome: "answered", reply: "Like this:\n```ts\nconst a = 1;" },
        { id: "F4", outcome: "answered", reply: "Yes" },
      ]),
      { codeChanged: true },
    );
    expect(renderReplies(resultsToAnswer(resolution), false)).toContain(
      "const a = 1;\n```\n\n> Is it documented?",
    );
  });

  test("a long reply is cut at its end", () => {
    const cleaned = cleanAgentReply(`Start ${"x".repeat(5_000)}`)!;
    expect(cleaned).toStartWith("Start ");
    expect(cleaned.length).toBeLessThan(1_600);
  });

  test("a confidential task posts none of the agent's text", () => {
    const itemized = resolve(stdout, { confidential: true });
    const body = renderReplies(resultsToAnswer(itemized), true);
    expect(body).toContain(CONFIDENTIAL_REPLY);
    expect(body).not.toContain("Safety");
    expect(body).not.toContain("public API");
    const fallback = resolve("The secret plan", { confidential: true });
    expect(renderUnstructuredReply(fallback)).toBe(
      `${CONFIDENTIAL_REPLY}\n\n${FEEDBACK_REPLY_MARKER}`,
    );
    expect(dashboardOutcome(fallback)).toEqual({
      outcome: "no_changes",
      answer: CONFIDENTIAL_REPLY,
    });
  });
});

describe("trusted bots", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.GITHUB_TRUSTED_BOTS;
    process.env.GITHUB_TRUSTED_BOTS = "review-app[bot]";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.GITHUB_TRUSTED_BOTS;
    else process.env.GITHUB_TRUSTED_BOTS = saved;
  });

  test("a bot's comment gets no text reply, a person's in the same run does", () => {
    const [first, second] = FEEDBACK.comments;
    const feedback = {
      ...FEEDBACK,
      reviewBodyId: undefined,
      conversationComments: [],
      comments: [{ ...first!, reviewer: "review-app[bot]" }, second!],
    };
    const reported = block([
      { id: "F1", outcome: "declined", reply: "no" },
      { id: "F2", outcome: "declined", reply: "no" },
    ]);
    expect(resultsToAnswer(resolve(reported, { feedback })).map((r) => r.item.sourceId)).toEqual([
      12,
    ]);
    const onlyBot = { ...feedback, comments: [feedback.comments[0]!] };
    expect(renderUnstructuredReply(resolve("text", { feedback: onlyBot }))).toBeUndefined();
  });
});

describe("outcomeReason", () => {
  test.each([
    [["answered", "answered"], false, "answered 2 comments, no code change"],
    [["declined"], false, "declined 1 comment, no code change"],
    [["changed", "answered", "declined"], true, "changed 1 comment, answered 1, declined 1"],
    [["changed", "changed"], true, undefined],
  ])("%p", (list, codeChanged, reason) => {
    const items = listFeedbackItems(FEEDBACK).slice(0, list.length);
    const feedback = {
      ...FEEDBACK,
      reviewBodyId: undefined,
      conversationComments: [],
      comments: items.map((_, index) => ({ ...FEEDBACK.comments[0]!, id: index + 1 })),
    };
    const stdout = block(
      list.map((outcome, index) => ({ id: `F${index + 1}`, outcome, reply: "text" })),
    );
    expect(outcomeReason(resolve(stdout, { codeChanged, feedback }))).toBe(reason);
  });
});
