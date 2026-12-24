import { describe, test, expect } from "bun:test";
import { JiraFormatter } from "../src/lib/trackers/jira/jira-formatter";

describe("JiraFormatter - @devintern/code Comment Markers", () => {
  test("createImplementationCommentADF should include marker", () => {
    const output = "I've successfully implemented the feature";
    const taskSummary = "Add login functionality";

    const adf = JiraFormatter.createImplementationCommentADF(output, taskSummary);

    // Should have header with robot emoji
    expect(adf[0].type).toBe("heading");
    expect(adf[0].content?.[0].type).toBe("emoji");
    expect(adf[0].content?.[1].text).toContain("Implementation Completed by @devintern/code");

    // Verify marker text is present (emoji is separate in ADF)
    const adfString = JSON.stringify(adf);
    expect(adfString).toContain("Implementation Completed by @devintern/code");
    expect(adfString).toContain("🤖");
  });

  test("createClarityAssessmentADF should include marker", () => {
    const assessment = {
      clarityScore: 8,
      isImplementable: true,
      summary: "Task is clear and implementable",
      issues: [],
      recommendations: [],
    };

    const adf = JiraFormatter.createClarityAssessmentADF(assessment);

    // Should have header with robot emoji
    expect(adf[0].type).toBe("heading");
    expect(adf[0].content?.[0].type).toBe("emoji");
    expect(adf[0].content?.[1].text).toContain("Automated Task Feasibility Assessment");

    // Verify marker text is present (emoji is separate in ADF)
    const adfString = JSON.stringify(adf);
    expect(adfString).toContain("Automated Task Feasibility Assessment");
    expect(adfString).toContain("🤖");
  });

  test("createIncompleteImplementationCommentADF should include marker", () => {
    const output = "Could not complete the task";
    const taskSummary = "Add login functionality";

    const adf = JiraFormatter.createIncompleteImplementationCommentADF(output, taskSummary);

    // Should have header with warning emoji
    expect(adf[0].type).toBe("heading");
    expect(adf[0].content?.[0].type).toBe("emoji");
    expect(adf[0].content?.[1].text).toContain("Implementation Incomplete");

    // Verify marker text is present (emoji is separate in ADF)
    const adfString = JSON.stringify(adf);
    expect(adfString).toContain("Implementation Incomplete");
    expect(adfString).toContain("⚠️");
    expect(adfString).toContain("To retry this task");
    expect(adfString).toContain("post a comment");
  });

  test("failed feasibility assessment includes retry pickup instructions", () => {
    const adf = JiraFormatter.createClarityAssessmentADF({
      clarityScore: 3,
      isImplementable: false,
      summary: "Requirements are vague",
      issues: [],
      recommendations: [],
    });
    const adfString = JSON.stringify(adf);
    expect(adfString).toContain("To retry this task");
    expect(adfString).toContain("post a comment");
  });

  test("passing feasibility assessment omits retry pickup instructions", () => {
    const adf = JiraFormatter.createClarityAssessmentADF({
      clarityScore: 8,
      isImplementable: true,
      summary: "Task is clear",
      issues: [],
      recommendations: [],
    });
    expect(JSON.stringify(adf)).not.toContain("To retry this task");
  });

  test("renders assumptions and out-of-scope items", () => {
    const adf = JiraFormatter.createClarityAssessmentADF({
      clarityScore: 7,
      isImplementable: true,
      summary: "Implementable with inferred details",
      issues: [],
      recommendations: [],
      assumptions: ["Reuses the existing auth middleware"],
      outOfScope: ["Migrating existing sessions"],
    });
    const adfString = JSON.stringify(adf);
    expect(adfString).toContain("Assumptions:");
    expect(adfString).toContain("Reuses the existing auth middleware");
    expect(adfString).toContain("Out of Scope:");
    expect(adfString).toContain("Migrating existing sessions");
  });

  test("renders issues with a missing severity or description", () => {
    const adfString = JSON.stringify(
      JiraFormatter.createClarityAssessmentADF({
        clarityScore: 4,
        isImplementable: false,
        summary: "Unclear",
        issues: [
          { category: "Scope", description: "No acceptance criteria" },
          { severity: "major", category: "Data" },
        ],
      }),
    );
    expect(adfString).toContain("Critical Issues Identified:");
    expect(adfString).toContain('"text":"🔵 "');
    expect(adfString).toContain('"text":"Scope"');
    expect(adfString).toContain(": No acceptance criteria");
    expect(adfString).toContain('"text":"🟡 "');
    expect(adfString).toContain('"text":"Data"');
    expect(adfString).toContain(": undefined");
  });

  test("renders an assessment without a score or verdict", () => {
    const adfString = JSON.stringify(JiraFormatter.createClarityAssessmentADF({}));
    expect(adfString).toContain("undefined/10");
    expect(adfString).toContain("Needs fundamental clarification");
  });

  test("keeps non-string list items as their JSON text", () => {
    const adfString = JSON.stringify(
      JiraFormatter.createClarityAssessmentADF({
        clarityScore: 6,
        isImplementable: true,
        recommendations: [42],
        assumptions: [{ area: "auth" }],
        outOfScope: ["Sessions", false],
      }),
    );
    expect(adfString).toContain("Recommendations:");
    expect(adfString).toContain('"text":"42"');
    expect(adfString).toContain(JSON.stringify(JSON.stringify({ area: "auth" })));
    expect(adfString).toContain('"text":"false"');
  });

  test("omits assumptions and out-of-scope sections when absent", () => {
    const adf = JiraFormatter.createClarityAssessmentADF({
      clarityScore: 8,
      isImplementable: true,
      summary: "Task is clear",
      issues: [],
      recommendations: [],
    });
    const adfString = JSON.stringify(adf);
    expect(adfString).not.toContain("Assumptions:");
    expect(adfString).not.toContain("Out of Scope:");
  });

  test("all @devintern/code comments should have unique identifiable markers", () => {
    const implementationADF = JiraFormatter.createImplementationCommentADF("test");
    const assessmentADF = JiraFormatter.createClarityAssessmentADF({
      clarityScore: 5,
      isImplementable: true,
      summary: "test",
      issues: [],
      recommendations: [],
    });
    const incompleteADF = JiraFormatter.createIncompleteImplementationCommentADF("test");

    // Each should have its unique header text for identification
    expect(implementationADF[0].content?.[1].text).toBe(
      " Implementation Completed by @devintern/code",
    );
    expect(assessmentADF[0].content?.[1].text).toBe(" Automated Task Feasibility Assessment");
    expect(incompleteADF[0].content?.[1].text).toBe(" Implementation Incomplete");

    // These text markers (without emoji) should be sufficient for filtering in getComments
    const implementationStr = JSON.stringify(implementationADF);
    const assessmentStr = JSON.stringify(assessmentADF);
    const incompleteStr = JSON.stringify(incompleteADF);

    expect(implementationStr).toContain("Implementation Completed by @devintern/code");
    expect(assessmentStr).toContain("Automated Task Feasibility Assessment");
    expect(incompleteStr).toContain("Implementation Incomplete");

    // And they should all have their respective emojis
    expect(implementationStr).toContain("🤖");
    expect(assessmentStr).toContain("🤖");
    expect(incompleteStr).toContain("⚠️");
  });
});

describe("JiraFormatter - short agent output", () => {
  const SUCCESS_FALLBACK = "completed the implementation successfully";

  test.each(["Error: Reached max turns (500)", "Done"])(
    "incomplete comment shows short output %p verbatim without claiming success",
    (output) => {
      const adf = JiraFormatter.createIncompleteImplementationCommentADF(output);
      const adfString = JSON.stringify(adf);
      expect(adfString).toContain(output);
      expect(adfString).not.toContain(SUCCESS_FALLBACK);
    },
  );

  test.each(["", "  \n\n ", "\u001b[31m\u001b[0m"])(
    "incomplete comment says there was no output for %p",
    (output) => {
      const adfString = JSON.stringify(
        JiraFormatter.createIncompleteImplementationCommentADF(output),
      );
      expect(adfString).toContain("The agent produced no output.");
      expect(adfString).not.toContain(SUCCESS_FALLBACK);
    },
  );

  test.each(["", "Done"])("success summary replaces short output %p", (output) => {
    const adfString = JSON.stringify(JiraFormatter.createImplementationCommentADF(output));
    expect(adfString).toContain(
      "@devintern completed the implementation successfully. Please check the committed changes for details.",
    );
  });

  test("success summary keeps output of 50 characters or more", () => {
    const output = "Added the login form and covered it with unit tests.";
    const adfString = JSON.stringify(JiraFormatter.createImplementationCommentADF(output));
    expect(adfString).toContain(output);
    expect(adfString).not.toContain(SUCCESS_FALLBACK);
  });
});
