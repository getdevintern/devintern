import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { recordDeliveredHead } from "../src/lib/agent/run-delivery-head";
import { beginRun, endRun, latestRunStage, recordRunStage } from "../src/lib/state/run-recorder";

function git(cwd: string, command: string): string {
  return execSync(`git -c user.email=t@t.co -c user.name=T ${command}`, {
    cwd,
    encoding: "utf8",
  }).trim();
}

describe("recordDeliveredHead", () => {
  let dir: string;
  let activeRun = false;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "devintern-delivery-head-"));
    git(dir, "init -q");
    writeFileSync(join(dir, "a.txt"), "v1\n");
    git(dir, "add .");
    git(dir, "commit -qm init");
    writeFileSync(join(dir, "a.txt"), "v2\n");
    git(dir, "add .");
    git(dir, "commit -qm fix");
    beginRun({ origin: "task", taskKey: "DELIVERY-HEAD" });
    activeRun = true;
  });

  afterEach(() => {
    if (activeRun) {
      endRun("succeeded", "test cleanup");
      activeRun = false;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("records the pushed head and the commits added after verification", async () => {
    const verifiedSha = git(dir, "rev-parse HEAD~1");
    const headSha = git(dir, "rev-parse HEAD");
    recordRunStage("verify", {
      status: "succeeded",
      summary: "Tests pass.",
      detail: { approved: true, summary: "Tests pass.", commitSha: verifiedSha },
    });

    await recordDeliveredHead(dir);

    const delivery = latestRunStage("delivery");
    expect(delivery?.status).toBe("succeeded");
    expect(JSON.parse(delivery!.detail!)).toEqual({
      commitSha: headSha,
      commitsAfterVerify: 1,
    });
  });

  test("records a delivery without a commit count when verification matched HEAD", async () => {
    const headSha = git(dir, "rev-parse HEAD");
    recordRunStage("verify", {
      status: "succeeded",
      summary: "Tests pass.",
      detail: { approved: true, summary: "Tests pass.", commitSha: headSha },
    });

    await recordDeliveredHead(dir);

    expect(JSON.parse(latestRunStage("delivery")!.detail!)).toEqual({ commitSha: headSha });
  });

  test("reports a rewritten head instead of counting the new base's commits", async () => {
    // Verification approved the feature commit; afterwards the stack-base guard
    // replays it onto a base that gained a commit, so the verified SHA stops
    // being an ancestor of HEAD without the feature patch changing.
    const verifiedSha = git(dir, "rev-parse HEAD");
    git(dir, "checkout -q -b feature");
    git(dir, "checkout -q -b base HEAD~1");
    writeFileSync(join(dir, "base.txt"), "base\n");
    git(dir, "add .");
    git(dir, "commit -qm base");
    git(dir, "checkout -q feature");
    git(dir, "rebase -q base");
    const headSha = git(dir, "rev-parse HEAD");
    // The old count-based measurement reports these as commits added after
    // verification: one new base commit plus the replayed feature commit.
    expect(Number(git(dir, `rev-list --count ${verifiedSha}..${headSha}`))).toBeGreaterThan(1);
    recordRunStage("verify", {
      status: "succeeded",
      summary: "Tests pass.",
      detail: { approved: true, summary: "Tests pass.", commitSha: verifiedSha },
    });

    await recordDeliveredHead(dir);

    const delivery = latestRunStage("delivery");
    expect(delivery?.summary).toContain("head history changed after verification");
    expect(JSON.parse(delivery!.detail!)).toEqual({ commitSha: headSha, historyRewritten: true });
  });
});
