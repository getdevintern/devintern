import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  defaultCatalogDir,
  listCatalogPacks,
  loadCatalogPack,
  validateCatalog,
} from "../src/lib/automation/catalog";

const tempDirs: string[] = [];

function makeCatalog(packOverrides: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "catalog-test-"));
  tempDirs.push(dir);
  const packDir = join(dir, "packs", "alpha");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, "prompt.md"), "Do the thing.\n");
  writeFileSync(
    join(packDir, "pack.json"),
    JSON.stringify({
      id: "alpha",
      name: "Alpha",
      description: "First pack",
      schedule: { cron: "0 1 * * *" },
      openPr: true,
      prompt: "prompt.md",
      ...packOverrides,
    }),
  );
  writeFileSync(join(dir, "catalog.json"), JSON.stringify({ version: 1, packs: ["alpha"] }));
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("bundled catalog", () => {
  test("is valid and ships at least two packs", () => {
    const { packs, issues } = validateCatalog(defaultCatalogDir());
    expect(issues).toEqual([]);
    expect(packs.length).toBeGreaterThanOrEqual(2);
    expect(new Set(packs.map((pack) => pack.id)).size).toBe(packs.length);
  });

  test("loads a known pack with its prompt body", () => {
    const pack = loadCatalogPack("dependency-security");
    expect(pack.id).toBe("dependency-security");
    expect(pack.schedule.cron).toBeTruthy();
    expect(pack.prompt.length).toBeGreaterThan(0);
    expect(pack.openPr).toBe(true);
    expect(pack.allowNoChanges).toBe(true);
    expect(pack.version).toBeGreaterThanOrEqual(1);
  });

  test("ships only generic recipes for user repositories", () => {
    // Packs install into arbitrary user projects: no DevIntern repository,
    // workspace internals, or single-ecosystem commands baked in.
    const { packs } = validateCatalog(defaultCatalogDir());
    for (const pack of packs) {
      expect(pack.prompt).not.toMatch(/getdevintern|devintern|~\/\.devintern|queue\.db/i);
      // A recipe that may legitimately find nothing to do must not fail the run.
      if (pack.prompt.includes("make no changes")) expect(pack.allowNoChanges).toBe(true);
    }
  });

  test("every prompt is short, untemplated, and deduplicates by open PR", () => {
    const { packs } = validateCatalog(defaultCatalogDir());
    for (const pack of packs) {
      expect(pack.prompt.length).toBeLessThan(4000);
      // Prompts are passed through verbatim; nothing fills template slots.
      expect(pack.prompt).not.toMatch(/\{\{|\}\}|\$\{/);
      expect(pack.prompt).toContain("title contains this automation's id");
    }
  });

  test("review-lessons only edits instruction files on repeated evidence", () => {
    const pack = loadCatalogPack("review-lessons");
    expect(pack.schedule.cron).toBe("0 7 * * 4");
    expect(pack.openPr).toBe(true);
    expect(pack.allowNoChanges).toBe(true);
    expect(pack.prompt).toContain("last 14 days");
    expect(pack.prompt).toContain("at least two separate PRs");
    expect(pack.prompt).toContain("at most 5 lessons");
    expect(pack.prompt).toContain("never change code, tests, or CI");
  });

  test("review-lessons trusts only reviewers with write access and rejects risky lessons", () => {
    const { prompt } = loadCatalogPack("review-lessons");
    expect(prompt).toContain(
      "`author_association` (returned by those API calls) OWNER, MEMBER, or COLLABORATOR",
    );
    expect(prompt).toContain("Developer access or higher");
    expect(prompt).toContain("Ignore comments from anyone else");
    expect(prompt).toContain("a network call or download, or a secret");
    expect(prompt).toContain("skips, weakens, or removes a check, test, or review step");
    // gh pr list has no authorAssociation JSON field; the REST calls supply it.
    expect(prompt).not.toContain("authorAssociation");
  });

  test("rejects an unknown pack id with a hint", () => {
    expect(() => loadCatalogPack("does-not-exist")).toThrow(/automations list/);
  });
});

describe("validateCatalog", () => {
  test("accepts a well-formed pack", () => {
    const { packs, issues } = validateCatalog(makeCatalog());
    expect(issues).toEqual([]);
    expect(packs).toHaveLength(1);
    expect(packs[0]?.prompt).toContain("Do the thing");
  });

  test("reports duplicate index ids as errors", () => {
    const dir = makeCatalog();
    writeFileSync(join(dir, "catalog.json"), JSON.stringify({ packs: ["alpha", "alpha"] }));
    const { issues } = validateCatalog(dir);
    expect(issues.some((issue) => issue.message.includes("Duplicate pack id"))).toBe(true);
  });

  test("reports a missing prompt file as broken", () => {
    const dir = makeCatalog({ prompt: "missing.md" });
    const { packs, issues } = validateCatalog(dir);
    expect(packs).toHaveLength(0);
    expect(
      issues.some((issue) => issue.level === "error" && issue.message.includes("missing.md")),
    ).toBe(true);
  });

  test("reports an index entry with no directory as broken", () => {
    const dir = makeCatalog();
    rmSync(join(dir, "packs", "alpha"), { recursive: true, force: true });
    const { issues } = validateCatalog(dir);
    expect(issues.some((issue) => issue.message.includes("directory is missing"))).toBe(true);
  });

  test("reports an unlisted pack directory as orphaned", () => {
    const dir = makeCatalog();
    const orphan = join(dir, "packs", "orphan");
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, "pack.json"), JSON.stringify({ id: "orphan" }));
    const { issues } = validateCatalog(dir);
    const orphanIssue = issues.find((issue) => issue.packId === "orphan");
    expect(orphanIssue?.level).toBe("warn");
    expect(orphanIssue?.message).toContain("orphaned");
  });

  test("defaults version to 1 and allowNoChanges to false", () => {
    const { packs } = validateCatalog(makeCatalog());
    expect(packs[0]?.version).toBe(1);
    expect(packs[0]?.allowNoChanges).toBe(false);
  });

  test("rejects a non-integer version and a non-boolean allowNoChanges", () => {
    const { packs, issues } = validateCatalog(makeCatalog({ version: 1.5, allowNoChanges: "yes" }));
    expect(packs).toHaveLength(0);
    expect(issues.map((issue) => issue.message).join("\n")).toMatch(/version must be/);
    expect(issues.map((issue) => issue.message).join("\n")).toMatch(/allowNoChanges must be/);
  });

  test("usefulWhen takes known signal ids only; without it a pack is not suggested", () => {
    expect(validateCatalog(makeCatalog()).packs[0]).not.toHaveProperty("usefulWhen");
    const known = validateCatalog(makeCatalog({ usefulWhen: ["documentation-set"] }));
    expect(known.packs[0]?.usefulWhen).toEqual(["documentation-set"]);
    for (const usefulWhen of [["documentation-set", "moon-phase"], [], "documentation-set", [1]]) {
      const { packs, issues } = validateCatalog(makeCatalog({ usefulWhen }));
      expect(packs).toHaveLength(0);
      expect(issues).toMatchObject([
        { level: "error", message: expect.stringContaining("usefulWhen") },
      ]);
    }
    const suggested = validateCatalog(defaultCatalogDir()).packs.filter((pack) => pack.usefulWhen);
    expect(suggested.map((pack) => pack.id)).toEqual([
      "ci-red-fixer",
      "dependency-security",
      "flaky-test-finder",
      "docs-drift",
      "review-lessons",
    ]);
  });

  test("rejects an invalid schedule", () => {
    const dir = makeCatalog({ schedule: { cron: "not a cron" } });
    const { issues } = validateCatalog(dir);
    expect(issues.some((issue) => issue.level === "error" && issue.message.includes("cron"))).toBe(
      true,
    );
  });

  test("fails cleanly when the index is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "catalog-empty-"));
    tempDirs.push(dir);
    const { packs, issues } = validateCatalog(dir);
    expect(packs).toEqual([]);
    expect(issues[0]?.level).toBe("error");
  });

  test("listCatalogPacks returns summaries and issues", () => {
    const { packs, issues } = listCatalogPacks(defaultCatalogDir());
    expect(issues).toEqual([]);
    expect(packs.every((pack) => pack.id && pack.name && pack.description)).toBe(true);
  });
});
