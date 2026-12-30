import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { checkGitHubIssues } from "../src/lib/init/github-repository-prompt";
import type { GitHubIssuesCheck } from "../src/lib/init/github-repository-prompt";
import { runTrackerSetup, updateTrackerCredentials } from "../src/lib/init/wizard";
import type { GitHubWizardConnect } from "../src/lib/init/github-credential-prompt";

const LABELS_PROMPT = "Comma-separated status label names";

let dir: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tracker-setup-origin-"));
  savedEnv = { GITHUB_REPO: process.env.GITHUB_REPO, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  delete process.env.GITHUB_REPO;
  delete process.env.GITHUB_TOKEN;
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("GitHub tracker setup and the checkout's origin", () => {
  async function run(
    options: {
      origin?: string;
      repoAnswer?: string;
      customize?: boolean;
      check?: GitHubIssuesCheck;
      github?: GitHubWizardConnect;
      /** Connection checks that fail before one passes; each is answered with "edit". */
      failures?: number;
    } = {},
  ) {
    const asked: string[] = [];
    const logs: string[] = [];
    let written = "";
    let failures = options.failures ?? 0;
    const result = await runTrackerSetup(
      async (question) => {
        asked.push(question);
        if (question.startsWith("Enter a number")) return "github";
        if (question.startsWith("Repository")) return options.repoAnswer ?? "";
        if (question.startsWith("What next?")) return "e";
        return "";
      },
      (message) => logs.push(message),
      async () => {
        if (failures-- > 0) throw new Error("fetch failed");
      },
      dir,
      {
        stepDefaults: options.origin ? { GITHUB_REPO: options.origin } : undefined,
        checkGitHubIssues: options.check,
        customize: options.customize,
        github: options.github,
        promptSecret: async () => "ghp_test_token",
        githubCliToken: () => null,
        writeEnv: async (content) => {
          written = content;
          return join(dir, ".env");
        },
      },
    );
    // The tracker menu is always the first question.
    return { result, asked: asked.slice(1), logs: logs.join("\n"), written };
  }

  test("a connection left for later still saves origin and checks no token", async () => {
    const { result, asked, written } = await run({
      origin: "acme/app",
      github: async () => "later",
      failures: 1,
    });
    expect(result?.trackerId).toBe("github");
    expect(asked).toEqual([]);
    expect(written).toContain("GITHUB_REPO=acme/app");
    expect(written).not.toMatch(/^GITHUB_TOKEN=/m);
  });

  test("origin is used without asking, and status labels are not asked", async () => {
    const checked: unknown[] = [];
    const { asked, logs, written } = await run({
      origin: "acme/app",
      check: async (...args) => {
        checked.push(args);
        return "readable";
      },
    });
    expect(asked).toEqual([]);
    expect(checked).toEqual([["acme/app", "ghp_test_token"]]);
    expect(logs).toContain("Repository: acme/app (from origin)");
    expect(logs).toContain("Status labels are optional: set their names under [trackers]");
    expect(logs).toContain("list them all in GITHUB_STATUS_LABELS in the env file");
    expect(written).toContain("\nGITHUB_REPO=acme/app\n");
  });

  test("without a GitHub origin only the repository is asked", async () => {
    const { result, asked } = await run({ repoAnswer: "acme/app" });
    expect(asked).toEqual(["Repository (e.g. owner/repo): "]);
    expect(result?.values.GITHUB_REPO).toBe("acme/app");
  });

  test.each([
    ["disabled", "Issues are disabled on acme/app (origin)"],
    ["no-access", "No access to acme/app (origin)"],
  ] as const)("asks the repository when origin's issues are %s", async (status, reason) => {
    const { result, asked, logs } = await run({
      origin: "acme/app",
      check: async () => status,
      repoAnswer: "other/repo",
    });
    expect(asked).toEqual(["Repository [acme/app]: "]);
    expect(logs).toContain(reason);
    expect(logs).not.toContain("(from origin)");
    expect(result?.values.GITHUB_REPO).toBe("other/repo");
  });

  test("a failed connection check lets the repository be changed", async () => {
    const { result, asked } = await run({
      origin: "acme/app",
      check: async () => "unknown",
      failures: 1,
      repoAnswer: "other/repo",
    });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toStartWith("What next?");
    expect(asked[1]).toBe("Repository [acme/app]: ");
    expect(result?.values.GITHUB_REPO).toBe("other/repo");
  });

  test("a different exported GITHUB_REPO keeps the question", async () => {
    process.env.GITHUB_REPO = "acme/issues";
    expect((await run({ origin: "acme/app" })).asked).toEqual(["Repository [acme/app]: "]);
    process.env.GITHUB_REPO = "Acme/App";
    expect((await run({ origin: "acme/app" })).asked).toEqual([]);
  });

  test("customize asks the repository and the status labels", async () => {
    const { asked } = await run({ origin: "acme/app", customize: true });
    expect(asked[0]).toBe("Repository [acme/app]: ");
    expect(asked[1]).toStartWith(LABELS_PROMPT);
    expect(asked).toHaveLength(2);
  });

  test("after a GitHub sign-in nothing is left to ask", async () => {
    const checked: unknown[] = [];
    const { result, asked } = await run({
      origin: "acme/app",
      github: async () => "oauth",
      check: async (...args) => {
        checked.push(args);
        return "readable";
      },
    });
    expect(asked).toEqual([]);
    expect(checked).toEqual([["acme/app", undefined]]);
    expect(result?.values).toEqual({ GITHUB_REPO: "acme/app" });
  });
});

describe("updating saved GitHub tracker settings", () => {
  async function update(content: string, customize?: boolean) {
    const envPath = join(dir, ".env");
    writeFileSync(envPath, content);
    const asked: string[] = [];
    await updateTrackerCredentials({
      trackerId: "github",
      envPath,
      cwd: dir,
      prompt: async (question) => {
        asked.push(question);
        return "";
      },
      promptSecret: async () => "",
      log: () => {},
      probe: async () => {},
      customize,
    });
    return { asked, saved: await Bun.file(envPath).text() };
  }

  const BASE = "TASK_TRACKER=github\nGITHUB_TOKEN=ghp_x\nGITHUB_REPO=acme/issues\n";

  test("Enter keeps the saved repository and status labels", async () => {
    const content = `${BASE}GITHUB_STATUS_LABELS=todo,doing\n`;
    const { asked, saved } = await update(content);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toStartWith(LABELS_PROMPT);
    expect(saved).toBe(content);
  });

  test("status labels that are not set are asked only with customize", async () => {
    expect((await update(BASE)).asked).toHaveLength(1);
    expect((await update(BASE, true)).asked).toHaveLength(2);
  });
});

describe("checkGitHubIssues", () => {
  async function check(response: () => Response | Promise<Response>) {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      response()) as unknown as typeof fetch);
    try {
      return await checkGitHubIssues("acme/app", "ghp_x");
    } finally {
      fetchSpy.mockRestore();
    }
  }

  test("reads has_issues, and tells no access from other failures", async () => {
    expect(await check(() => Response.json({ has_issues: true }))).toBe("readable");
    expect(await check(() => Response.json({ has_issues: false }))).toBe("disabled");
    expect(await check(() => Response.json({}))).toBe("unknown");
    expect(await check(() => new Response("{}", { status: 404 }))).toBe("no-access");
    expect(await check(() => new Response("{}", { status: 401 }))).toBe("unknown");
    expect(await check(() => Promise.reject(new Error("offline")))).toBe("unknown");
  });
});
