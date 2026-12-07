import { describe, expect, test } from "bun:test";

import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { validateReloadedWorkspaceConfig } from "../src/lib/workspace/worker-reload";

const BASE = '[defaults]\ntracker = "jira"\n';

describe("[orchestrator]", () => {
  test("defaults apply when the table is absent", () => {
    expect(parseWorkspaceConfig(BASE).orchestrator).toEqual({
      conformanceReview: true,
      maxSupervisorTurns: 10,
      maxTurnsPerTask: 3,
      maxAutoRetries: 2,
    });
  });

  test("reads every key and canonicalizes the harness", () => {
    const config = parseWorkspaceConfig(
      `${BASE}[orchestrator]\nmax_supervisor_turns = 4\nmax_turns_per_task = 1\nmax_auto_retries = 0\nharness = "claude"\n`,
    );
    expect(config.orchestrator).toMatchObject({
      maxSupervisorTurns: 4,
      maxTurnsPerTask: 1,
      maxAutoRetries: 0,
    });
    expect(config.orchestrator.harness).toBeTruthy();
  });

  test("conformance_review can be turned off", () => {
    const config = parseWorkspaceConfig(`${BASE}[orchestrator]\nconformance_review = false\n`);
    expect(config.orchestrator.conformanceReview).toBe(false);
  });

  test.each([
    ['conformance_review = "yes"', "[orchestrator].conformance_review must be a boolean"],
    ["max_supervisor_turns = -1", "[orchestrator].max_supervisor_turns must be an integer"],
    ['max_turns_per_task = "3"', "[orchestrator].max_turns_per_task must be an integer"],
    ["max_auto_retries = 1.5", "[orchestrator].max_auto_retries must be an integer"],
    ['harness = "nope"', '[orchestrator].harness "nope" is not a known agent harness'],
    ["retries = 3", "[orchestrator].retries is not supported"],
  ])("rejects %s", (line, message) => {
    expect(() => parseWorkspaceConfig(`${BASE}[orchestrator]\n${line}\n`)).toThrow(message);
  });

  test("a worker reload accepts edits (they apply live)", () => {
    const current = parseWorkspaceConfig(BASE);
    const next = parseWorkspaceConfig(`${BASE}[orchestrator]\nmax_supervisor_turns = 3\n`);
    expect(() =>
      validateReloadedWorkspaceConfig(next, current, { multiTeam: false, sourceCount: 1 }),
    ).not.toThrow();
  });
});
