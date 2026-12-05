import { expect, test } from "bun:test";

import { buildSupervisorPrompt } from "../src/lib/plans/supervisor-prompt";

test("failure text, trigger details and answers are framed as untrusted data", () => {
  const prompt = buildSupervisorPrompt({
    plan: { id: "p1", title: "T", goal: "G", contract: "C" },
    tasks: [],
    planTriggers: ["PLAN-TRIGGER-TEXT"],
    instructions: [],
    questions: [
      {
        status: "answered",
        question: "Q?",
        answer: "ANSWER-TEXT",
        answeredBy: "cli",
      } as never,
    ],
    turn: { number: 1, max: 5 },
    focus: [
      {
        localId: "api",
        title: "API",
        status: "failed",
        dependsOn: [],
        triggers: [{ kind: "blocked", detail: "DETAIL-INJECT" }],
        brief: "b",
        result: { outcome: "failed", error: "ERROR-INJECT" },
      },
    ],
  });
  for (const text of ["DETAIL-INJECT", "ERROR-INJECT", "ANSWER-TEXT", "PLAN-TRIGGER-TEXT"]) {
    const at = prompt.indexOf(text);
    const begin = prompt.lastIndexOf("BEGIN UNTRUSTED EXTERNAL CONTENT", at);
    const end = prompt.lastIndexOf("END UNTRUSTED EXTERNAL CONTENT", at);
    expect(begin).toBeGreaterThan(end);
  }
});
