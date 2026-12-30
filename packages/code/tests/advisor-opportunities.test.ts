import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import { readAdvisor, storeEvaluation } from "../src/lib/advisor/evaluate";
import type { AdvisorTarget } from "../src/lib/advisor/evaluate";
import { CheckoutFiles } from "../src/lib/advisor/checkout-files";
import { packOpportunities, readPackWorkspace } from "../src/lib/advisor/pack-opportunities";
import { packInstallsFromComments } from "../src/lib/automation/pack-comment";
import { loadCatalogPack } from "../src/lib/automation/catalog";
import { installCatalogPack } from "../src/lib/automation/install";
import { runWorkerAdviseAction } from "../src/lib/worker/advise-command";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { AdvisorFixture, HOUR, NOW } from "./advisor-fixture";

const SECURITY = "pack:dependency-security:web";
const DOCS = "pack:docs-drift:web";

const toml = (...repos: string[]) =>
  [
    '[defaults]\ntracker = "markdown"\n',
    ...repos.map(
      (repo) => `[[repos]]\nname = "${repo}"\nremote = "https://github.com/acme/${repo}.git"\n`,
    ),
  ].join("\n");

let fixture: AdvisorFixture;
beforeEach(() => {
  setSystemTime(new Date(NOW));
  fixture = new AdvisorFixture(toml("web"));
});
afterEach(() => {
  setSystemTime();
  fixture.dispose();
});

const checkout = (repo = "web", name = "base") =>
  join(fixture.workspaceDir, "worktrees", repo, name);
function put(path: string, content = "x\n", dir = checkout()): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}
const putDocs = (dir = checkout(), count = 5, folder = "docs") => {
  for (let i = 0; i < count; i++) put(`${folder}/page-${i}.md`, "x\n", dir);
};
const remove = (path: string) => rmSync(join(checkout(), path), { recursive: true });
const useWorkspace = (text: string) => {
  fixture.dispose();
  fixture = new AdvisorFixture(text);
};

const read = (all = false, target: Partial<AdvisorTarget> = {}) =>
  readAdvisor({ ...fixture.target, ...target }, { all });
const keys = (all = false) => read(all).opportunities?.map(({ key }) => key);
const statuses = () => read(true).opportunities?.map(({ key, status }) => [key, status]);

function capture(command: (io: { stdout(t: string): void; stderr(t: string): void }) => number) {
  let stdout = "";
  let stderr = "";
  const code = command({ stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) });
  return { code, stdout, stderr };
}
const advise = (...args: string[]) =>
  capture((io) =>
    runWorkerReadCommand("advise", [...args, "--workspace", fixture.workspaceDir], io),
  );
const act = (action: "dismiss" | "fixed" | "reopen", ...args: string[]) =>
  capture((io) =>
    runWorkerAdviseAction(action, [...args, "--workspace", fixture.workspaceDir], io),
  );
const install = (
  packId: string,
  options: { repo?: string; id?: string; disabled?: boolean } = {},
) =>
  installCatalogPack({
    workspaceDir: fixture.workspaceDir,
    pack: loadCatalogPack(packId),
    repo: "web",
    ...options,
  });

describe("dependency-security", () => {
  test("a lockfile without an update tool yields one opportunity in the contract's shape", () => {
    put("bun.lock");
    expect(read()).toMatchObject({ findings: [], checkCount: 7, moreOpportunities: 0 });
    // Only dependency-security: dependency-freshness is never suggested next to it.
    expect(read().opportunities).toEqual([
      {
        key: SECURITY,
        status: "open",
        repo: "web",
        title: "Keep web's dependencies free of known vulnerabilities",
        detail: "web has a bun.lock and no Dependabot or Renovate configuration.",
        action: { kind: "add_pack", packId: "dependency-security" },
        requires: ["gh signed in on the worker host"],
        docsPath: "/docs/code/automation-packs",
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    ]);
  });

  test.each(["poetry.lock", "Cargo.lock", "go.sum", "Gemfile.lock", "composer.lock", "yarn.lock"])(
    "%s counts",
    (lockfile) => {
      put(lockfile);
      expect(read().opportunities?.[0]?.detail).toContain(`a ${lockfile} and no `);
    },
  );

  test.each([
    "renovate.json",
    ".renovaterc.json5",
    ".github/renovate.json5",
    ".github/dependabot.yml",
    ".github/dependabot.yaml",
    ".github/workflows/renovate.yml",
    ".gitlab/renovate.json",
    ".snyk",
  ])("%s removes it", (config) => {
    put("bun.lock");
    put(config);
    expect(keys()).toEqual([]);
  });

  test("a renovate key in package.json removes it, and so does a manifest that cannot be judged", () => {
    put("bun.lock");
    put("package.json", "{}");
    expect(keys()).toEqual([SECURITY]);
    for (const text of ['{"renovate": {}}', "{", " ".repeat(1024 * 1024) + "{}"]) {
      put("package.json", text);
      expect(keys()).toEqual([]);
    }
  });

  test("no lockfile, an empty, nested or git-ignored one is no evidence", () => {
    put("package.json", "{}");
    put("yarn.lock", "");
    put("examples/demo/bun.lock");
    put("package-lock.json");
    put(".gitignore", "# local\n/package-lock.json\n");
    expect(keys()).toEqual([]);
    put(".gitignore", "*.json\n!package-lock.json\n");
    expect(keys()).toEqual([SECURITY]);
  });
});

describe("docs-drift", () => {
  test("needs five pages in a docs folder; project files and records do not count", () => {
    put("README.md");
    putDocs(checkout(), 4);
    put("docs/README.md");
    put("docs/CHANGELOG.md");
    put("docs/diagram.png");
    for (let i = 0; i < 6; i++) put(`docs/adr/${i}.md`);
    expect(keys()).toEqual([]);
    put("docs/guides/setup.mdx");
    expect(read().opportunities).toMatchObject([
      { key: DOCS, detail: "web has at least 5 Markdown pages under docs/." },
    ]);
  });

  test("pages that git ignores are not the repository's", () => {
    putDocs(checkout(), 6, "docs/generated");
    expect(keys()).toEqual([DOCS]);
    put(".gitignore", "docs/generated/\n");
    expect(keys()).toEqual([]);
  });
});

describe("untrusted or missing checkouts", () => {
  test("a missing checkout, or a file in its place, gives nothing", () => {
    expect(read()).toMatchObject({ opportunities: [], moreOpportunities: 0 });
    mkdirSync(dirname(checkout()), { recursive: true });
    writeFileSync(checkout(), "not a directory");
    expect(keys()).toEqual([]);
  });

  test.skipIf(process.getuid?.() === 0)("an unreadable checkout or folder gives nothing", () => {
    put("bun.lock");
    put(".github/dependabot.yml");
    for (const dir of [join(checkout(), ".github"), checkout()]) {
      chmodSync(dir, 0o000);
      try {
        expect(keys()).toEqual([]);
      } finally {
        chmodSync(dir, 0o755);
      }
    }
  });

  test("symlinks out of the checkout are not followed", () => {
    const outside = mkdtempSync(join(tmpdir(), "advisor-outside-"));
    try {
      put("bun.lock", "x\n", outside);
      putDocs(outside);
      mkdirSync(checkout(), { recursive: true });
      symlinkSync(join(outside, "bun.lock"), join(checkout(), "bun.lock"));
      symlinkSync(join(outside, "docs"), join(checkout(), "docs"));
      expect(keys()).toEqual([]);
      // A configuration folder that is a symlink may hold an update tool: unknown, not absent.
      remove("bun.lock");
      put("bun.lock");
      expect(keys()).toEqual([SECURITY]);
      symlinkSync(outside, join(checkout(), ".github"));
      expect(keys()).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("the pull request checkout is read when there is no base checkout", () => {
    put("bun.lock", "x\n", checkout("web", "pr-jobs"));
    expect(keys()).toEqual([SECURITY]);
  });
});

describe("installed packs", () => {
  beforeEach(() => put("bun.lock"));

  test.each([{}, { id: "weekly-audit" }, { id: "weekly-audit", disabled: true }])(
    "installing it with %j resolves the opportunity",
    (options) => {
      storeEvaluation(fixture.target);
      install("dependency-security", options);
      expect(keys()).toEqual([]);
      expect(statuses()).toEqual([[SECURITY, "resolved"]]);
      // The comment alone, or the prompt alone, is enough.
      if (options.id) {
        const prompt = join(fixture.workspaceDir, "prompts", "weekly-audit.md");
        appendFileSync(prompt, "Also check the Dockerfile.\n");
        expect(keys()).toEqual([]);
      }
    },
  );

  test("the prompt text identifies a pack whose comment is gone", () => {
    const prompt = JSON.stringify(loadCatalogPack("dependency-security").prompt);
    appendFileSync(
      join(fixture.workspaceDir, "workspace.toml"),
      `\n[[automations]]\nid = "audit"\nenabled = false\ncron = "0 8 * * 1"\nrepo = "web"\nprompt = ${prompt}\n`,
    );
    expect(keys()).toEqual([]);
  });

  test("the comment belongs to the entry right below it only", () => {
    const text = [
      '# Installed from automation pack "docs-drift" (version 1). Text',
      "",
      "[[automations]]",
      "enabled = true",
      'id = "a"',
      "[[automations]]",
      'id = "b"',
      '# Installed from automation pack "review-lessons" (version 1). Entry removed',
      "[worker]",
      "[[automations]]",
      'id = "c"',
    ].join("\n");
    expect([...packInstallsFromComments(text)]).toEqual([["a", { packId: "docs-drift" }]]);
  });

  test("a manual_only repository gets none", () => {
    useWorkspace(`${toml("web", "api")}manual_only = true\n`);
    put("bun.lock", "x\n", checkout("api"));
    expect(keys()).toEqual([]);
    put("bun.lock");
    expect(keys()).toEqual([SECURITY]);
  });

  test("an unreadable workspace.toml leaves the field out and keeps the stored state", () => {
    storeEvaluation(fixture.target);
    writeFileSync(join(fixture.workspaceDir, "workspace.toml"), "[");
    expect(read()).not.toHaveProperty("opportunities");
    storeEvaluation(fixture.target);
    const stored = fixture.db.query("SELECT key, status FROM advisor_opportunities").all();
    expect(stored).toEqual([{ key: SECURITY, status: "open" }]);
  });
});

describe("state", () => {
  test("keeps the first sighting, resolves without evidence, and opens again", () => {
    put("bun.lock");
    storeEvaluation(fixture.target);
    remove("bun.lock");
    storeEvaluation({ ...fixture.target, now: NOW + HOUR });
    expect(statuses()).toEqual([[SECURITY, "resolved"]]);
    put("bun.lock");
    expect(read(false, { now: NOW + 2 * HOUR }).opportunities).toMatchObject([
      { status: "open", firstSeenAt: NOW, lastSeenAt: NOW + 2 * HOUR },
    ]);
  });

  test("a dismissal is permanent, also after the evidence went and returned", () => {
    put("bun.lock");
    expect(act("dismiss", SECURITY, "--reason", "Handled").stdout).toContain("is now dismissed");
    const isDismissed = () => {
      storeEvaluation(fixture.target);
      expect(keys()).toEqual([]);
      expect(read(true).opportunities).toMatchObject([
        { key: SECURITY, status: "dismissed", dismissedReason: "Handled" },
      ]);
    };
    isDismissed();
    remove("bun.lock");
    isDismissed();
    put("bun.lock");
    isDismissed();

    const reopened = JSON.parse(act("reopen", SECURITY, "--json").stdout);
    expect(reopened).toMatchObject({ opportunity: { key: SECURITY, status: "open" } });
    expect(reopened.opportunity).not.toHaveProperty("dismissedReason");
    expect(keys()).toEqual([SECURITY]);
  });

  test("findings and opportunities do not mix, and reading stores nothing", () => {
    put("bun.lock");
    putDocs();
    const { opportunities, moreOpportunities: _more, ...rest } = read(true);
    expect(opportunities).toHaveLength(2);
    remove("bun.lock");
    remove("docs");
    const { opportunities: _none, moreOpportunities: _zero, ...without } = read(true);
    expect(rest).toEqual(without);
    const table = "SELECT 1 FROM sqlite_master WHERE name = 'advisor_opportunities'";
    expect(fixture.db.query(table).get()).toBeNull();
  });

  test("an unknown key, a resolved one, and fixed are refused", () => {
    put("bun.lock");
    const refused = (...args: Parameters<typeof act>) => {
      const result = act(...args, "--json");
      expect(result.code).toBe(1);
      return JSON.parse(result.stdout);
    };
    expect(refused("fixed", SECURITY)).toMatchObject({ errorCode: "invalid_arguments" });
    expect(refused("dismiss", DOCS)).toMatchObject({
      errorCode: "not_found",
      error: `no advisor opportunity "${DOCS}"`,
    });
    storeEvaluation(fixture.target);
    remove("bun.lock");
    expect(refused("dismiss", SECURITY).error).toContain("already resolved");
  });
});

test("five candidates over three repositories: three shown, one per repository", () => {
  useWorkspace(toml("web", "api", "site"));
  for (const repo of ["web", "api", "site"]) put("go.sum", "x\n", checkout(repo));
  for (const repo of ["web", "api"]) putDocs(checkout(repo));
  const report = read();
  expect(report.opportunities?.map(({ repo }) => repo)).toEqual(["web", "api", "site"]);
  expect(report.moreOpportunities).toBe(2);

  // Every printed command works, in any order: only the first takes the pack's own id.
  const commands = advise().stdout.match(/devintern automations add .*/g) ?? [];
  const flag = `--workspace ${join(fixture.workspaceDir, "workspace.toml")}`;
  expect(commands).toEqual([
    `devintern automations add dependency-security --repo web ${flag}`,
    `devintern automations add dependency-security --repo api --id dependency-security-api ${flag}`,
    `devintern automations add dependency-security --repo site --id dependency-security-site ${flag}`,
  ]);
  install("dependency-security");
  expect(read().opportunities?.map(({ key, action }) => [key, action])).toEqual([
    [DOCS, { kind: "add_pack", packId: "docs-drift" }],
    [
      "pack:dependency-security:api",
      {
        kind: "add_pack",
        packId: "dependency-security",
        automationId: "dependency-security-api",
      },
    ],
    [
      "pack:dependency-security:site",
      {
        kind: "add_pack",
        packId: "dependency-security",
        automationId: "dependency-security-site",
      },
    ],
  ]);
  install("dependency-security", { repo: "api", id: "dependency-security-api" });
  expect(read().moreOpportunities).toBe(0);
});

test("advise prints opportunities after the findings, and nothing without any", () => {
  expect(advise().stdout).not.toContain("Opportunities");
  put("bun.lock");
  const { code, stdout } = advise();
  expect(code).toBe(0);
  const parts = [
    "No open findings",
    "Opportunities:",
    "💡 Keep web's dependencies",
    "web has a bun.lock and no Dependabot",
    "Needs: gh signed in",
    "Add:  devintern automations add dependency-security --repo web",
    `Key:  ${SECURITY}`,
    "worker advise dismiss <key>",
    "Not enough data: ",
  ].map((text) => stdout.indexOf(text));
  expect(parts).not.toContain(-1);
  expect(parts).toEqual([...parts].sort((a, b) => a - b));
  act("dismiss", SECURITY, "--reason", "Handled");
  const all = advise("--all").stdout;
  expect(all).toContain("vulnerabilities (dismissed)");
  expect(all).toContain("Dismissed: Handled");
  expect(all).not.toContain("Add:  ");
});

test("without a worker database opportunities are listed, and it is not created", async () => {
  put("bun.lock");
  const dbPath = `${fixture.dbPath}.missing`;
  expect(read(false, { dbPath })).toMatchObject({
    notEvaluated: true,
    findings: [],
    opportunities: [{ key: SECURITY, status: "open" }],
    moreOpportunities: 0,
  });
  // Setup names the checkout itself, since the worker has none yet.
  const own = mkdtempSync(join(tmpdir(), "advisor-own-"));
  putDocs(own);
  const checkouts = new Map([["web", own]]);
  expect(read(false, { dbPath, checkouts }).opportunities).toMatchObject([{ key: DOCS }]);
  rmSync(own, { recursive: true });

  const server = startDashboardServer({
    port: 0,
    dbPath,
    queueDbPath: dbPath,
    workspaceDir: fixture.workspaceDir,
  });
  try {
    const base = `http://127.0.0.1:${server.port}/api/advisor`;
    expect(await (await fetch(base)).json()).toMatchObject({ opportunities: [{ key: SECURITY }] });
    const dismiss = await fetch(`${base}/findings/${encodeURIComponent(SECURITY)}/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: new URL(base).origin },
    });
    expect(dismiss.status).toBe(409);
  } finally {
    await server.stop(true);
  }
  expect(existsSync(dbPath)).toBe(false);
});

test("packOpportunities reads the given files, for every repository or only the named one", () => {
  useWorkspace(toml("api", "web"));
  put("bun.lock", "x\n", checkout("api"));
  put("bun.lock");
  const own = mkdtempSync(join(tmpdir(), "advisor-own-"));
  try {
    putDocs(own);
    const workspace = readPackWorkspace(fixture.workspaceDir);
    if (!workspace) throw new Error("the workspace cannot be read");
    const filesOf = (repo: string) => new CheckoutFiles(repo === "web" ? own : checkout(repo));
    const judge = (only?: string) => {
      const asked: string[] = [];
      const hostActivity = ({ name }: { name: string }) => void asked.push(name);
      const { drafts, unknownKeys } = packOpportunities(workspace, filesOf, hostActivity, only);
      return {
        asked,
        drafts: drafts.map(({ key }) => key),
        unknownRepos: [...new Set([...unknownKeys].map((key) => key.split(":")[2]))],
      };
    };
    expect(judge()).toEqual({
      asked: ["api", "web"],
      drafts: ["pack:dependency-security:api", DOCS],
      unknownRepos: ["api", "web"],
    });
    expect(judge("web")).toEqual({ asked: ["web"], drafts: [DOCS], unknownRepos: ["web"] });
    expect(judge("gone")).toEqual({ asked: [], drafts: [], unknownRepos: [] });
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

test("the dashboard dismisses and reopens an opportunity", async () => {
  put("bun.lock");
  const { dbPath, workspaceDir } = fixture;
  const server = startDashboardServer({ port: 0, dbPath, queueDbPath: dbPath, workspaceDir });
  const base = `http://127.0.0.1:${server.port}/api/advisor`;
  const post = async (action: string, key = SECURITY) => {
    const response = await fetch(`${base}/findings/${encodeURIComponent(key)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: new URL(base).origin },
      body: "{}",
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    expect(await post("dismiss")).toMatchObject({
      status: 200,
      body: { opportunity: { key: SECURITY, status: "dismissed" } },
    });
    expect(keys()).toEqual([]);
    expect((await post("fixed")).status).toBe(409);
    expect((await post("dismiss", DOCS)).status).toBe(404);
    expect(await post("reopen")).toMatchObject({ body: { opportunity: { status: "open" } } });
  } finally {
    await server.stop(true);
  }
});

test("an opportunity links to the latest trial in its repository", () => {
  put("yarn.lock");
  const trial = { automation_id: "dependency-security", repo: "web", origin: "manual", trial: 1 };
  const latest = () => read().opportunities?.[0]?.latestTrial;
  expect(latest()).toBeUndefined();
  fixture.run({ ...trial, trial: 0 });
  fixture.run({ ...trial, repo: "api" });
  fixture.run({ ...trial, automation_id: "docs-drift" });
  expect(latest()).toBeUndefined();
  fixture.run({ ...trial, status: "failed", ago: 2 * HOUR });
  const runId = fixture.run({ ...trial, status: "in_progress" });
  expect(latest()).toEqual({ runId, status: "in_progress", startedAt: NOW - HOUR });
});

test("a broken opportunity table does not cost the findings", () => {
  put("bun.lock");
  const db = new Database(fixture.dbPath);
  db.run("CREATE TABLE advisor_opportunities (key TEXT)");
  db.close();
  const report = read();
  expect(report.findings).toEqual([]);
  expect(report).not.toHaveProperty("opportunities");
});
