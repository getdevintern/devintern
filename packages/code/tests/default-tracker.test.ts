import { describe, expect, test } from "bun:test";

import { defaultTrackerChoice } from "../src/lib/init/default-tracker";

const none = { hasGitHubToken: false, hasGitLabToken: false };

describe("defaultTrackerChoice", () => {
  test("GitHub origin with a token picks GitHub Issues", () => {
    for (const originRemote of ["git@github.com:acme/app.git", "https://github.com/acme/app"]) {
      expect(defaultTrackerChoice({ ...none, originRemote, hasGitHubToken: true })).toBe("github");
    }
  });

  test("GitLab origin with a token picks GitLab", () => {
    expect(
      defaultTrackerChoice({
        ...none,
        originRemote: "git@gitlab.com:acme/app.git",
        hasGitLabToken: true,
      }),
    ).toBe("gitlab");
  });

  test("falls back to markdown without a matching token, origin, or host", () => {
    expect(defaultTrackerChoice({ ...none, originRemote: "git@github.com:acme/app.git" })).toBe(
      "markdown",
    );
    expect(
      defaultTrackerChoice({
        ...none,
        originRemote: "git@gitlab.com:a/b.git",
        hasGitHubToken: true,
      }),
    ).toBe("markdown");
    expect(defaultTrackerChoice({ ...none, hasGitHubToken: true })).toBe("markdown");
    expect(
      defaultTrackerChoice({ ...none, originRemote: "/srv/repo.git", hasGitHubToken: true }),
    ).toBe("markdown");
  });
});
