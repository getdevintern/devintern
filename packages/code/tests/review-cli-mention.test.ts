import { expect, test } from "bun:test";
import { DASHBOARD_FEEDBACK_ENV, readDashboardFeedback } from "../src/lib/review/mention-trigger";

const payload = { proposalId: "p_1", body: "Split it.", actor: "dashboard:alice", chatId: "c1" };

test("--mention dashboard:<id> plus the env JSON yields the trigger", () => {
  const env = { [DASHBOARD_FEEDBACK_ENV]: JSON.stringify(payload) };
  expect(readDashboardFeedback("dashboard:p_1", env)).toEqual({ kind: "dashboard", ...payload });
});

test("a missing, malformed or other-proposal env yields nothing", () => {
  expect(readDashboardFeedback("dashboard:p_1", {})).toBeUndefined();
  expect(readDashboardFeedback("dashboard:p_1", { [DASHBOARD_FEEDBACK_ENV]: "{" })).toBeUndefined();
  expect(
    readDashboardFeedback("dashboard:p_2", { [DASHBOARD_FEEDBACK_ENV]: JSON.stringify(payload) }),
  ).toBeUndefined();
});
