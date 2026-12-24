import { describe, expect, test } from "bun:test";

import {
  askAttachRun,
  askSecurityIssue,
  describeRun,
  descriptionTemplate,
  descriptionWarning,
  upgradeHint,
} from "../src/lib/report/consent";

const answer = (value: string | null) => async () => value;

describe("report questions", () => {
  test("the security question defaults to no", async () => {
    expect(await askSecurityIssue(answer(""))).toBe(false);
    expect(await askSecurityIssue(answer(null))).toBe(false);
    expect(await askSecurityIssue(answer(" Y "))).toBe(true);
    expect(await askSecurityIssue(answer("yes"))).toBe(true);
  });

  test("the attach-run question defaults to yes", async () => {
    expect(await askAttachRun(answer(""))).toBe(true);
    expect(await askAttachRun(answer("n"))).toBe(false);
    expect(await askAttachRun(answer("No"))).toBe(false);
  });

  test("the description template asks about the affected component only for security", () => {
    expect(descriptionTemplate(false)).toContain("Steps to reproduce");
    expect(descriptionTemplate(false)).not.toContain("Affected component");
    expect(descriptionTemplate(true)).toContain("Affected component or behavior");
  });

  test("warns on short or title-only descriptions", () => {
    const title = "Worker stops";
    expect(descriptionWarning(title, "worker stops.")).toContain("repeats the title");
    expect(descriptionWarning(title, "It broke, please confirm.")).toContain("very short");
    expect(descriptionWarning(title, Array(20).fill("word").join(" "))).toBeNull();
  });

  test("describes the run with a terminal-safe local title", () => {
    const lines = describeRun(
      {
        status: "escalated",
        reason: "verify failed\nsecond line",
        startedAt: "2026-12-06T08:32:00.000Z",
        stages: [],
      },
      "Fix \u001b[31mlogin\u0007",
    ).join("\n");
    expect(lines).toContain("task: Fix login (shown here only, not sent)");
    expect(lines).toContain("status: escalated");
    expect(lines).toContain("reason: verify failed second line");
    expect(lines).toContain("started: 2026-12-06T08:32:00.000Z");
  });
});

describe("upgrade hint", () => {
  const latest = (version: string | null) => async () => version;

  test("suggests upgrading only when a newer version is published", async () => {
    expect(await upgradeHint("1.0.0", { env: {}, latestVersion: latest("1.2.0") })).toContain(
      "You are on 1.0.0, latest is 1.2.0",
    );
    expect(await upgradeHint("1.2.0", { env: {}, latestVersion: latest("1.2.0") })).toBeNull();
    expect(await upgradeHint("1.0.0", { env: {}, latestVersion: latest(null) })).toBeNull();
  });

  test("respects the update-check opt-out", async () => {
    const env = { DEVINTERN_NO_UPDATE: "1" };
    expect(await upgradeHint("1.0.0", { env, latestVersion: latest("2.0.0") })).toBeNull();
  });
});
