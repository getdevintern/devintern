/** The auto-merge rules and open PR limits in the `GET /api/workspace` view. */

import { describe, expect, test } from "bun:test";

import { toWorkspaceConfigView } from "../src/lib/observability/dashboard-workspace";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";

const WORKSPACE_DIR = "/srv/devintern-view-test";

function view({ workspace = "", defaults = "", repo = "" } = {}) {
  const toml = `[workspace]
${workspace}
[defaults]
tracker = "markdown"
${defaults}
[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"
${repo}
[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"
`;
  return toWorkspaceConfigView(parseWorkspaceConfig(toml), WORKSPACE_DIR);
}

describe("auto-merge in the workspace view", () => {
  test("is reported off by default, with no repository entries", () => {
    const { autoMerge } = view();
    expect(autoMerge.enabled).toBe(false);
    expect(autoMerge.repos).toEqual([]);
  });

  test("carries the defaults and the built-in deny paths when on", () => {
    const { autoMerge } = view({ workspace: "auto_merge = true" });
    expect(autoMerge).toEqual({
      enabled: true,
      method: "squash",
      review: true,
      recheckOnPush: false,
      reviewLabel: "needs-human-review",
      mergedLabel: "auto-merged",
      builtinDenyPaths: [".github/**", "**/CODEOWNERS"],
      safePaths: [],
      denyPaths: [],
      reviewPaths: [],
      policy: "strict",
      requireChecks: false,
      hasReviewInstructions: false,
      hasRules: false,
      repos: [],
    });
  });

  test("a repository list replaces the workspace list, and the rest is inherited", () => {
    const { autoMerge } = view({
      workspace: `auto_merge = true
auto_merge_safe_paths = ["docs/"]
auto_merge_deny_paths = ["bun.lock"]
auto_merge_require_checks = true`,
      repo: 'auto_merge_deny_paths = ["./src/billing/**"]',
    });
    expect(autoMerge.safePaths).toEqual(["docs/**"]);
    expect(autoMerge.denyPaths).toEqual(["bun.lock"]);
    expect(autoMerge.repos).toEqual([
      expect.objectContaining({
        name: "api",
        overrides: ["deny paths"],
        safePaths: ["docs/**"],
        denyPaths: ["src/billing/**"],
        requireChecks: true,
      }),
    ]);
  });

  test("sends that custom rules and instructions are set, never their text", () => {
    const result = view({
      workspace: `auto_merge = true
auto_merge_policy = "custom"
auto_merge_rules_file = "rules/merge.md"
auto_merge_review_instructions = "SECRET-INSTRUCTIONS"`,
      repo: `auto_merge_rules = "SECRET-RULES"
auto_merge_review_instructions = ""`,
    });
    expect(result.autoMerge).toMatchObject({
      policy: "custom",
      hasRules: true,
      hasReviewInstructions: true,
      rulesFile: `${WORKSPACE_DIR}/rules/merge.md`,
    });
    const [api] = result.autoMerge.repos;
    expect(api).toMatchObject({ hasRules: true, hasReviewInstructions: false });
    expect(api).not.toHaveProperty("rulesFile");
    expect(JSON.stringify(result)).not.toContain("SECRET-");
  });

  test("flags automations-only mode", () => {
    const { autoMerge } = view({ workspace: 'mode = "automations_only"\nauto_merge = true' });
    expect(autoMerge.automationsOnly).toBe(true);
  });
});

describe("max_open_prs in the workspace view", () => {
  test("is absent when unset", () => {
    const result = view();
    expect(result.defaults.maxOpenPrs).toBeUndefined();
    expect(result.repos.map((repo) => repo.maxOpenPrs)).toEqual([undefined, undefined]);
  });

  test("keeps an explicit 0", () => {
    expect(view({ defaults: "max_open_prs = 0" }).defaults.maxOpenPrs).toBe(0);
  });

  test("reports the default and a repository's own value", () => {
    const result = view({ defaults: "max_open_prs = 5", repo: "max_open_prs = 0" });
    expect(result.defaults.maxOpenPrs).toBe(5);
    expect(result.repos.map((repo) => repo.maxOpenPrs)).toEqual([0, undefined]);
  });
});
