import { describe, expect, test } from "bun:test";
import {
  formatAgentInputNeededMarkdown,
  formatAssessmentFailureMarkdown,
  formatClarityAssessmentMarkdown,
  formatEstimationCommentMarkdown,
  formatImplementationCommentMarkdown,
  formatIncompleteImplementationCommentMarkdown,
  formatProcessingFailureMarkdown,
  isAutomationFailureCommentText,
  isDevInternCommentText,
  isProcessingFailureCommentText,
  RETRY_PICKUP_BODY,
} from "../src/lib/trackers/shared/markdown-comment-formatter";

describe("markdown-comment-formatter - clarity assessment", () => {
  test("formats passing assessment as markdown with marker", () => {
    const markdown = formatClarityAssessmentMarkdown({
      clarityScore: 8,
      isImplementable: true,
      summary: "Task is clear and implementable",
      issues: [],
      recommendations: [],
    });

    expect(markdown).toContain("Automated Task Feasibility Assessment");
    expect(markdown).toContain("**Clarity Score:** 8/10");
    expect(markdown).toContain("✅ Ready for implementation");
    expect(markdown).toContain("**Summary:** Task is clear and implementable");
    expect(markdown).not.toContain('"clarityScore"');
  });

  test("includes issues and recommendations", () => {
    const markdown = formatClarityAssessmentMarkdown({
      clarityScore: 4,
      isImplementable: false,
      summary: "Requirements are vague",
      issues: [
        {
          category: "Scope",
          description: "Acceptance criteria missing",
          severity: "critical",
        },
      ],
      recommendations: ["Add acceptance criteria", "Link design mockups"],
    });

    expect(markdown).toContain("❌ Needs fundamental clarification");
    expect(markdown).toContain("**Critical Issues Identified:**");
    expect(markdown).toContain("🔴 **Scope:** Acceptance criteria missing");
    expect(markdown).toContain("1. Add acceptance criteria");
    expect(markdown).toContain("2. Link design mockups");
    expect(markdown).toContain(RETRY_PICKUP_BODY);
  });

  test("passing assessment does not include retry pickup instructions", () => {
    const markdown = formatClarityAssessmentMarkdown({
      clarityScore: 8,
      isImplementable: true,
      summary: "Task is clear and implementable",
      issues: [],
      recommendations: [],
    });
    expect(markdown).not.toContain(RETRY_PICKUP_BODY);
  });

  test("renders assumptions and out-of-scope items", () => {
    const markdown = formatClarityAssessmentMarkdown({
      clarityScore: 7,
      isImplementable: true,
      summary: "Implementable with inferred details",
      issues: [],
      recommendations: [],
      assumptions: ["Reuses the existing auth middleware", "No schema migration is required"],
      outOfScope: ["Migrating existing sessions", "Admin UI changes"],
    });

    expect(markdown).toContain("**Assumptions:**");
    expect(markdown).toContain("- Reuses the existing auth middleware");
    expect(markdown).toContain("- No schema migration is required");
    expect(markdown).toContain("**Out of Scope:**");
    expect(markdown).toContain("- Migrating existing sessions");
    expect(markdown).toContain("- Admin UI changes");
  });

  test("omits assumptions and out-of-scope sections when absent or empty", () => {
    const markdown = formatClarityAssessmentMarkdown({
      clarityScore: 8,
      isImplementable: true,
      summary: "Task is clear",
      issues: [],
      recommendations: [],
      assumptions: [],
      outOfScope: [],
    });

    expect(markdown).not.toContain("**Assumptions:**");
    expect(markdown).not.toContain("**Out of Scope:**");
  });
});

describe("markdown-comment-formatter - comment bodies", () => {
  test("implementation comment includes marker, summary, and output", () => {
    const body = formatImplementationCommentMarkdown("Did the thing.", "Fix login bug");
    expect(body).toContain("Implementation Completed by @devintern/code");
    expect(body).toContain("Task: Fix login bug");
    expect(body).toContain("Did the thing.");
    expect(isDevInternCommentText(body)).toBe(true);
  });

  test("implementation comment truncates long agent output", () => {
    const body = formatImplementationCommentMarkdown("x".repeat(10000));
    expect(body.length).toBeLessThan(9000);
  });

  test("incomplete comment includes marker", () => {
    const body = formatIncompleteImplementationCommentMarkdown("Partial work", "Fix login bug");
    expect(body).toContain("⚠️ Implementation Incomplete");
    expect(body).toContain("Task: Fix login bug");
    expect(body).toContain(RETRY_PICKUP_BODY);
    expect(body).toContain("post a comment");
    expect(isDevInternCommentText(body)).toBe(true);
  });

  test("processing-failure comment includes reason, branch hint, and retry pickup", () => {
    const body = formatProcessingFailureMarkdown("DEV-87", "Agent exited with code 1");
    expect(body).toContain("Automated implementation did not complete");
    expect(body).toContain("Agent exited with code 1");
    expect(body).toContain("feature/dev-87");
    expect(body).toContain(RETRY_PICKUP_BODY);
    expect(isDevInternCommentText(body)).toBe(true);
  });

  test("agent-input-needed comment is recognizable as automation", () => {
    const body = formatAgentInputNeededMarkdown(["Which port should the server use?"]);
    expect(body).toContain("The agent needs input");
    expect(body).toContain("- Which port should the server use?");
    expect(body).toContain("Answer in the task description or a comment");
    expect(isDevInternCommentText(body)).toBe(true);
    // The retry gate holds the ticket only while this comment is on it.
    expect(isAutomationFailureCommentText(body)).toBe(true);
  });

  test("automation failure detection covers both failure comment kinds", () => {
    const incomplete = formatIncompleteImplementationCommentMarkdown("Partial work");
    const processingFailure = formatProcessingFailureMarkdown("DEV-87", "killed by SIGTERM");

    expect(isProcessingFailureCommentText(processingFailure)).toBe(true);
    expect(isAutomationFailureCommentText(incomplete)).toBe(true);
    expect(isAutomationFailureCommentText(processingFailure)).toBe(true);

    // Automation comments must not masquerade as user-initiated activity.
    for (const body of [incomplete, processingFailure]) {
      expect(isDevInternCommentText(body)).toBe(true);
    }
  });

  test("non-automation text does not trip the failure markers", () => {
    expect(isAutomationFailureCommentText("Looks good, ship it!")).toBe(false);
    expect(isProcessingFailureCommentText("The implementation was fine")).toBe(false);
  });

  test("assessment failure bodies name the reason", () => {
    expect(formatAssessmentFailureMarkdown("max-turns")).toContain("maximum turn limit");
    expect(formatAssessmentFailureMarkdown("parse-error")).toContain("could not be parsed");
  });
});

describe("markdown-comment-formatter - estimation comment", () => {
  test("formats estimation with confidence bar, risks, and unclear areas", () => {
    const markdown = formatEstimationCommentMarkdown({
      storyPoints: 5,
      confidence: "medium",
      implementationConfidence: 7,
      reasoning: "Moderate scope with some unknowns.",
      risks: ["API contract may change"],
      unclearAreas: ["Error handling expectations"],
      summary: "Medium-sized task",
    });

    expect(markdown).toContain("Automated Story Points Estimation");
    expect(markdown).toContain("**Story Points:** 5");
    expect(markdown).toContain("🟡 medium");
    expect(markdown).toContain("7/10");
    expect(markdown).toContain("#### Reasoning");
    expect(markdown).toContain("- API contract may change");
    expect(markdown).toContain("- Error handling expectations");
    expect(markdown).not.toContain("Low confidence estimate");
    expect(isDevInternCommentText(markdown)).toBe(true);
  });

  test("adds low-confidence warning", () => {
    const markdown = formatEstimationCommentMarkdown({
      storyPoints: 8,
      confidence: "low",
      reasoning: "Very unclear.",
      risks: [],
      unclearAreas: [],
      summary: "Unclear task",
    });

    expect(markdown).toContain("🔴 low");
    expect(markdown).toContain("Low confidence estimate");
  });
});
