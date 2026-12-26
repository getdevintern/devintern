import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { CatalogPack } from "../src/lib/automation/catalog";
import { listCatalogPacks, loadCatalogPack } from "../src/lib/automation/catalog";
import { installCatalogPack, tomlBasicString } from "../src/lib/automation/install";
import { loadAutomationPrompt } from "../src/lib/automation/prompt";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";
import { runWorkerScaffold } from "../src/lib/workspace/init";
import { workspaceConfigPath } from "../src/lib/workspace/paths";

function fakePack(overrides: Partial<CatalogPack> = {}): CatalogPack {
  return {
    id: "fake-pack",
    name: "Fake pack",
    description: "A test pack",
    schedule: { cron: "0 1 * * *" },
    openPr: true,
    version: 1,
    allowNoChanges: true,
    prompt: "Do one safe thing.\n",
    promptFile: "prompt.md",
    dir: "/tmp",
    ...overrides,
  };
}

describe("installCatalogPack", () => {
  let rootDir: string;
  let workspaceDir: string;
  let previousOverride: string | undefined;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "pack-install-"));
    workspaceDir = join(rootDir, "workspace");
    previousOverride = process.env.DEVINTERN_WORKSPACE_DIR;
    process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
    runWorkerScaffold();
  });

  afterEach(() => {
    if (previousOverride === undefined) {
      delete process.env.DEVINTERN_WORKSPACE_DIR;
    } else {
      process.env.DEVINTERN_WORKSPACE_DIR = previousOverride;
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("installs a bundled pack as a valid, runnable automation", () => {
    const pack = loadCatalogPack("dependency-security");
    const result = installCatalogPack({ workspaceDir, pack });

    expect(result.added).toBe(true);
    const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    const automation = config.automations.find((entry) => entry.id === "dependency-security");
    expect(automation).toBeDefined();
    expect(automation?.enabled).toBe(true);
    expect(automation?.cron).toBe("0 8 * * 1");
    expect(automation?.openPr).toBe(true);
    expect(automation?.allowNoChanges).toBe(true);
    // The prompt lives in prompts/<id>.md, not in workspace.toml.
    expect(automation?.prompt).toBeUndefined();
    expect(automation?.promptFile).toBe("prompts/dependency-security.md");
    expect(result.promptPath).toBe(join(workspaceDir, "prompts", "dependency-security.md"));
    const loaded = automation ? loadAutomationPrompt(automation, workspaceDir) : undefined;
    expect(loaded).toEqual({ ok: true, text: `${pack.prompt.trimEnd()}\n` });
  });

  test("installs every bundled pack into one workspace", () => {
    const { packs, issues } = listCatalogPacks();
    expect(issues).toEqual([]);
    for (const summary of packs) {
      expect(installCatalogPack({ workspaceDir, pack: loadCatalogPack(summary.id) }).added).toBe(
        true,
      );
    }
    const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    expect(config.automations.map((entry) => entry.id)).toEqual(packs.map((pack) => pack.id));
  });

  test("writes the prompt to a file and a pack version marker", () => {
    installCatalogPack({
      workspaceDir,
      pack: fakePack({ prompt: 'Search "my-pack in:title".\n\nThen report.\n', version: 3 }),
      now: Date.UTC(2026, 11, 2, 8, 30, 15, 250),
    });
    const text = readFileSync(workspaceConfigPath(workspaceDir), "utf8");
    expect(text).toContain(
      '# Installed from automation pack "fake-pack" (version 3). Added 2026-12-02T08:30:15Z. ',
    );
    expect(text).toContain('prompt_file = "prompts/fake-pack.md"');
    expect(text).not.toContain("\nprompt = ");
    expect(text).toContain("allow_no_changes = true");
    expect(readFileSync(join(workspaceDir, "prompts", "fake-pack.md"), "utf8")).toBe(
      'Search "my-pack in:title".\n\nThen report.\n',
    );
  });

  test("stays idempotent for an entry installed with an inline prompt", () => {
    const configPath = workspaceConfigPath(workspaceDir);
    writeFileSync(
      configPath,
      `${readFileSync(configPath, "utf8")}\n[[automations]]\nid = "fake-pack"\nenabled = true\n` +
        `cron = "0 1 * * *"\nopen_pr = true\nallow_no_changes = true\n` +
        `prompt = """\nDo one safe thing."""\n`,
    );
    expect(installCatalogPack({ workspaceDir, pack: fakePack() }).added).toBe(false);
  });

  test("reports a conflict when the installed prompt file was edited", () => {
    installCatalogPack({ workspaceDir, pack: fakePack() });
    writeFileSync(join(workspaceDir, "prompts", "fake-pack.md"), "Edited by hand.\n");
    expect(() => installCatalogPack({ workspaceDir, pack: fakePack() })).toThrow(/already exists/);
  });

  test("never overwrites an existing prompt file with other content", () => {
    mkdirSync(join(workspaceDir, "prompts"), { recursive: true });
    writeFileSync(join(workspaceDir, "prompts", "fake-pack.md"), "Mine.\n");
    const before = readFileSync(workspaceConfigPath(workspaceDir), "utf8");
    expect(() => installCatalogPack({ workspaceDir, pack: fakePack() })).toThrow(
      /already exists with different content/,
    );
    expect(readFileSync(join(workspaceDir, "prompts", "fake-pack.md"), "utf8")).toBe("Mine.\n");
    expect(readFileSync(workspaceConfigPath(workspaceDir), "utf8")).toBe(before);
  });

  test("is idempotent for an identical install", () => {
    const pack = loadCatalogPack("docs-drift");
    expect(installCatalogPack({ workspaceDir, pack }).added).toBe(true);
    expect(installCatalogPack({ workspaceDir, pack }).added).toBe(false);
    const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    expect(config.automations.filter((entry) => entry.id === "docs-drift")).toHaveLength(1);
  });

  test("supports an id override and installing disabled", () => {
    installCatalogPack({
      workspaceDir,
      pack: loadCatalogPack("flaky-test-finder"),
      id: "flaky-web",
      disabled: true,
    });
    const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    const automation = config.automations.find((entry) => entry.id === "flaky-web");
    expect(automation?.enabled).toBe(false);
  });

  test("refuses a conflicting existing id", () => {
    installCatalogPack({ workspaceDir, pack: loadCatalogPack("docs-drift") });
    expect(() =>
      installCatalogPack({
        workspaceDir,
        pack: loadCatalogPack("ci-red-fixer"),
        id: "docs-drift",
      }),
    ).toThrow(/already exists/);
  });

  test("reports a conflict when a repeat install changes enabled", () => {
    const pack = loadCatalogPack("docs-drift");
    installCatalogPack({ workspaceDir, pack, disabled: true });
    expect(() => installCatalogPack({ workspaceDir, pack })).toThrow(/already exists/);
  });

  test("reports a conflict when the installed prompt was edited", () => {
    installCatalogPack({ workspaceDir, pack: fakePack() });
    expect(() =>
      installCatalogPack({ workspaceDir, pack: fakePack({ prompt: "Do another thing.\n" }) }),
    ).toThrow(/already exists/);
  });

  test("requires --repo in a multi-repo workspace and validates the name", () => {
    writeFileSync(
      workspaceConfigPath(workspaceDir),
      `[defaults]
tracker = "jira"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "frontend"
remote = "git@github.com:acme/frontend.git"
`,
    );
    const pack = loadCatalogPack("ci-red-fixer");
    expect(() => installCatalogPack({ workspaceDir, pack })).toThrow(/multiple repositories/);
    expect(() => installCatalogPack({ workspaceDir, pack, repo: "nope" })).toThrow(
      /does not match any/,
    );

    installCatalogPack({ workspaceDir, pack, repo: "backend" });
    const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    expect(config.automations[0]?.repo).toBe("backend");

    const lessons = loadCatalogPack("review-lessons");
    expect(installCatalogPack({ workspaceDir, pack: lessons, repo: "frontend" }).added).toBe(true);
    const updated = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
    const installed = updated.automations.find((entry) => entry.id === "review-lessons");
    expect(installed?.repo).toBe("frontend");
    expect(installed?.cron).toBe("0 7 * * 4");
    expect(installed?.openPr).toBe(true);
    expect(installed?.allowNoChanges).toBe(true);
    expect(readFileSync(join(workspaceDir, "prompts", "review-lessons.md"), "utf8")).toBe(
      lessons.prompt,
    );
  });

  describe("manual_only repos", () => {
    const writeRepos = (repos: { name: string; manualOnly?: boolean }[]): string => {
      const content = [
        "[defaults]",
        'tracker = "jira"',
        ...repos.flatMap((entry) => [
          "",
          "[[repos]]",
          `name = "${entry.name}"`,
          `remote = "git@github.com:acme/${entry.name}.git"`,
          ...(entry.manualOnly ? ["manual_only = true"] : []),
        ]),
        "",
      ].join("\n");
      writeFileSync(workspaceConfigPath(workspaceDir), content);
      return content;
    };
    const readConfigFile = (): string => readFileSync(workspaceConfigPath(workspaceDir), "utf8");

    test("targets the single worker repo without --repo", () => {
      writeRepos([{ name: "web" }, { name: "laptop-app", manualOnly: true }]);
      const result = installCatalogPack({ workspaceDir, pack: fakePack() });
      expect(result).toMatchObject({ added: true, repo: "web" });
      const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
      expect(config.automations[0]?.repo).toBe("web");
      // Re-running the same install stays idempotent.
      expect(installCatalogPack({ workspaceDir, pack: fakePack() }).added).toBe(false);
    });

    test("lists only worker repos when several need --repo", () => {
      const before = writeRepos([
        { name: "web" },
        { name: "api" },
        { name: "laptop-app", manualOnly: true },
      ]);
      expect(() => installCatalogPack({ workspaceDir, pack: fakePack() })).toThrow(
        "This workspace has multiple repositories; pass --repo <name> (web, api).",
      );
      expect(readConfigFile()).toBe(before);
    });

    test("rejects --repo naming a manual_only repo before writing", () => {
      const before = writeRepos([{ name: "web" }, { name: "laptop-app", manualOnly: true }]);
      expect(() =>
        installCatalogPack({ workspaceDir, pack: fakePack(), repo: "laptop-app" }),
      ).toThrow(
        'Repo "laptop-app" is manual_only; the worker does not run automations there. Worker repos: web.',
      );
      expect(readConfigFile()).toBe(before);
      expect(() => installCatalogPack({ workspaceDir, pack: fakePack(), repo: "nope" })).toThrow(
        /does not match any \[\[repos\]\] name \(web\)/,
      );
      expect(readConfigFile()).toBe(before);
    });

    test("refuses to install when every repo is manual_only", () => {
      const before = writeRepos([{ name: "laptop-app", manualOnly: true }]);
      expect(() => installCatalogPack({ workspaceDir, pack: fakePack() })).toThrow(
        /No repos configured for the worker .*\(manual_only repos are skipped\).*devintern worker add-repo/,
      );
      expect(readConfigFile()).toBe(before);
    });
  });

  test("rejects an unsafe id override before writing", () => {
    expect(() => installCatalogPack({ workspaceDir, pack: fakePack(), id: "../escape" })).toThrow(
      /Invalid automation id/,
    );
    expect(loadWorkspaceConfig(workspaceConfigPath(workspaceDir)).automations).toHaveLength(0);
  });

  test("fails without a workspace.toml", () => {
    const emptyDir = join(rootDir, "empty");
    mkdirSync(emptyDir, { recursive: true });
    expect(() => installCatalogPack({ workspaceDir: emptyDir, pack: fakePack() })).toThrow(
      /No workspace.toml/,
    );
  });
});

describe("tomlBasicString", () => {
  test("escapes quotes, backslashes, and newlines", () => {
    expect(tomlBasicString('a"b\\c\nd\te')).toBe('"a\\"b\\\\c\\nd\\te"');
  });
});
