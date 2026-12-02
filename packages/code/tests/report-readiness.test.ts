import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { createBugReporter } from "../src/lib/report/api";
import { summarizeReportPayload } from "../src/lib/report/preview";
import { buildReportReadiness } from "../src/lib/report/readiness";
import {
  collectWorkspaceReadiness,
  sandboxVerdict,
  workspaceIdentifiers,
} from "../src/lib/report/readiness-source";
import type { ReportReadinessInput, ReportReadinessSource } from "../src/lib/report/types";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "report-readiness-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

const token = `ghp_${"a".repeat(36)}`;

function fakeReadiness(): ReportReadinessInput {
  return {
    checks: [
      {
        id: "workspace-config",
        status: "ok",
        detail: `1 repo (${homedir()}/.devintern/workspace.toml)`,
      },
      { id: "work-sources", status: "fail", detail: `jira: rejected token ${token}` },
      { id: "entitlement", status: "warn", detail: "skipped (--offline)" },
      { id: "git-identity", status: "action", detail: "commits as someone@example.com" },
      { id: "odd", status: "bogus" },
    ],
    sandbox: {
      configured: "native",
      harness: "codex",
      nextRun: { kind: "provider", provider: "native" },
      nextRunFails: true,
      native: {
        available: false,
        reason: `bwrap: cannot create a sandbox (RTM_NEWADDR) in ${homedir()}/work`,
      },
    },
  };
}

function reporter(source: ReportReadinessSource, timeoutMs?: number) {
  return createBugReporter({
    cwd: workdir,
    configDir: workdir,
    cliVersion: "9.9.9",
    endpoint: "https://reports.example.test/api/reports",
    readiness: source,
    ...(timeoutMs !== undefined ? { readinessTimeoutMs: timeoutMs } : {}),
  });
}

const draft = {
  title: "Worker idle",
  description: "Nothing happens",
  logs: false,
  attachRun: false,
};

describe("report readiness section", () => {
  test("adds redacted doctor checks and the sandbox verdict to the payload", async () => {
    const prepared = await reporter(async () => fakeReadiness()).prepare(draft);
    const readiness = prepared.payload.readiness;
    expect(prepared.payload.schema).toBe(1);
    if (!readiness || "error" in readiness) throw new Error("expected readiness checks");

    expect(readiness.checks.map((c) => [c.id, c.status])).toEqual([
      ["workspace-config", "ok"],
      ["work-sources", "fail"],
      ["entitlement", "warn"],
      ["git-identity", "action"],
      ["odd", "warn"],
    ]);
    expect(readiness.checks[0]!.detail).toBe("1 repo (~/.devintern/workspace.toml)");
    expect(readiness.checks[3]!.detail).toBe("commits as <email>");
    expect(readiness.sandbox).toMatchObject({
      configured: "native",
      harness: "codex",
      nextRun: { kind: "provider", provider: "native" },
      nextRunFails: true,
      native: { available: false },
    });
    expect(readiness.sandbox?.native?.reason).toContain("RTM_NEWADDR) in ~/work");

    const serialized = JSON.stringify(prepared.payload);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(homedir() + "/");
    expect(serialized).not.toContain("someone@example.com");
  });

  test("the preview summarizes failing checks and the sandbox decision", async () => {
    const prepared = await reporter(async () => fakeReadiness()).prepare(draft);
    const summary = summarizeReportPayload(prepared.payload, { shareIdentifiers: false });
    expect(summary.readiness).toEqual({
      checks: 5,
      failing: ["work-sources", "git-identity"],
      warnings: 2,
      sandbox: "native",
      sandboxFails: true,
    });
  });

  test("a throwing source still sends the report with readiness.error", async () => {
    const prepared = await reporter(async () => {
      throw new Error(`cannot read ${homedir()}/.devintern/workspace.toml`);
    }).prepare(draft);
    expect(prepared.payload.readiness).toEqual({
      error: "cannot read ~/.devintern/workspace.toml",
    });
    expect(summarizeReportPayload(prepared.payload, { shareIdentifiers: false }).readiness).toEqual(
      { checks: 0, failing: [], warnings: 0, error: "cannot read ~/.devintern/workspace.toml" },
    );
  });

  test("a slow source times out into readiness.error", async () => {
    const started = Date.now();
    const prepared = await reporter(() => new Promise(() => {}), 50).prepare(draft);
    expect(prepared.payload.readiness).toEqual({ error: "timed out after 0s" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("a timed-out source is aborted", async () => {
    let received: AbortSignal | undefined;
    const readiness = await buildReportReadiness(
      (signal) => {
        received = signal;
        return new Promise(() => {});
      },
      { cwd: workdir },
      20,
    );
    expect(readiness).toEqual({ error: "timed out after 0s" });
    expect(received?.aborted).toBe(true);
  });

  test("a source that finishes in time is not aborted", async () => {
    let received: AbortSignal | undefined;
    await buildReportReadiness(
      async (signal) => {
        received = signal;
        return fakeReadiness();
      },
      { cwd: workdir },
    );
    expect(received?.aborted).toBe(false);
  });

  test("no workspace, no source, or --no-diagnostics omits the section", async () => {
    expect((await reporter(async () => null).prepare(draft)).payload).not.toHaveProperty(
      "readiness",
    );
    let called = false;
    const skipped = await reporter(async () => {
      called = true;
      return fakeReadiness();
    }).prepare({ ...draft, diagnostics: false });
    expect(skipped.payload).not.toHaveProperty("readiness");
    expect(called).toBe(false);
    const plain = await createBugReporter({ cwd: workdir, configDir: workdir }).prepare(draft);
    expect(plain.payload).not.toHaveProperty("readiness");
  });

  test("masks workspace identifiers unless the user shares them", async () => {
    const input = async (): Promise<ReportReadinessInput> => ({
      checks: [
        {
          id: "repo",
          status: "warn",
          detail: '[[repos]] "billing" (https://github.com/acme/billing): skipped',
        },
        { id: "credentials", status: "ok", detail: 'jira (team "payments")' },
      ],
      identifiers: [
        { text: "acme/billing", replacement: "<repo>" },
        { text: '"billing"', replacement: '"<repo>"' },
        { text: '"payments"', replacement: '"<team>"' },
      ],
    });
    const masked = await buildReportReadiness(input, { cwd: workdir });
    if (!masked || "error" in masked) throw new Error("expected checks");
    expect(masked.checks.map((c) => c.detail)).toEqual([
      '[[repos]] "<repo>" (https://github.com/<repo>): skipped',
      'jira (team "<team>")',
    ]);
    const shared = await buildReportReadiness(input, { cwd: workdir, shareIdentifiers: true });
    if (!shared || "error" in shared) throw new Error("expected checks");
    expect(shared.checks[0]!.detail).toContain("acme/billing");
  });

  test("masks bare repo, team and work-source names in details", async () => {
    const input = async (): Promise<ReportReadinessInput> => ({
      checks: [
        { id: "query", status: "warn", detail: "team-x-github: skipped (--offline)" },
        { id: "credentials", status: "fail", detail: "team-x: missing GITHUB_TOKEN" },
        { id: "repo", status: "warn", detail: "billing: skipped (--offline), see acme/billing" },
        { id: "work-sources", status: "ok", detail: 'jira (team "team-x")' },
      ],
      identifiers: [
        { text: "acme/billing", replacement: "<repo>" },
        { text: '"billing"', replacement: '"<repo>"' },
        { text: "billing", replacement: "<repo>" },
        { text: '"team-x"', replacement: '"<team>"' },
        { text: "team-x", replacement: "<team>" },
      ],
    });
    const masked = await buildReportReadiness(input, { cwd: workdir });
    if (!masked || "error" in masked) throw new Error("expected checks");
    expect(masked.checks.map((c) => c.detail)).toEqual([
      "<team>-github: skipped (--offline)",
      "<team>: missing GITHUB_TOKEN",
      "<repo>: skipped (--offline), see <repo>",
      'jira (team "<team>")',
    ]);
    const text = JSON.stringify(masked);
    expect(text).not.toContain("team-x");
    expect(text).not.toContain("billing");

    const shared = await buildReportReadiness(input, { cwd: workdir, shareIdentifiers: true });
    if (!shared || "error" in shared) throw new Error("expected checks");
    expect(shared.checks.map((c) => c.detail)).toEqual([
      "team-x-github: skipped (--offline)",
      "team-x: missing GITHUB_TOKEN",
      "billing: skipped (--offline), see acme/billing",
      'jira (team "team-x")',
    ]);
  });

  test("names that collide with check ids and harness names keep the code-defined fields", async () => {
    const masked = await buildReportReadiness(
      async () => ({
        checks: [
          { id: "worker", status: "ok", detail: "worker service running" },
          { id: "agent-start", status: "fail", detail: "agent: token missing" },
        ],
        sandbox: {
          configured: "claude",
          harness: "agent",
          nextRun: { kind: "error", provider: "worker", reason: "agent", message: "claude off" },
          nextRunFails: true,
        },
        identifiers: [
          { text: "worker", replacement: "<repo>" },
          { text: "claude", replacement: "<repo>" },
          { text: "agent", replacement: "<team>" },
        ],
      }),
      { cwd: workdir },
    );
    if (!masked || "error" in masked) throw new Error("expected checks");
    expect(masked.checks).toEqual([
      { id: "worker", status: "ok", detail: "<repo> service running" },
      { id: "agent-start", status: "fail", detail: "<team>: token missing" },
    ]);
    expect(masked.sandbox).toEqual({
      configured: "claude",
      harness: "agent",
      nextRun: { kind: "error", provider: "worker", reason: "agent", message: "<repo> off" },
      nextRunFails: true,
    });
  });

  test("a short bare name is not masked inside an unrelated word", async () => {
    const masked = await buildReportReadiness(
      async () => ({
        checks: [{ id: "repo", status: "warn", detail: "api: rapid retries; apis; api-github" }],
        identifiers: [{ text: "api", replacement: "<repo>" }],
      }),
      { cwd: workdir },
    );
    if (!masked || "error" in masked) throw new Error("expected checks");
    expect(masked.checks[0]!.detail).toBe("<repo>: rapid retries; apis; <repo>-github");
  });

  test("a name that matches its own placeholder is masked once", async () => {
    const masked = await buildReportReadiness(
      async () => ({
        checks: [{ id: "repo", status: "warn", detail: '[[repos]] "repo": repo skipped' }],
        identifiers: [
          { text: '"repo"', replacement: '"<repo>"' },
          { text: "repo", replacement: "<repo>" },
        ],
      }),
      { cwd: workdir },
    );
    if (!masked || "error" in masked) throw new Error("expected checks");
    expect(masked.checks[0]!.detail).toBe('[[repos]] "<repo>": <repo> skipped');
  });

  test("buildReportReadiness caps detail length", async () => {
    const result = await buildReportReadiness(
      async () => ({ checks: [{ id: "x", status: "ok", detail: "y".repeat(5_000) }] }),
      { cwd: workdir },
    );
    if (!result || "error" in result) throw new Error("expected checks");
    expect(result.checks[0]!.detail!.length).toBeLessThanOrEqual(500);
  });
});

describe("workspace readiness source", () => {
  test("returns null without a workspace.toml", async () => {
    expect(await collectWorkspaceReadiness({ DEVINTERN_WORKSPACE_DIR: workdir })).toBeNull();
  });

  test("scopes to an explicit workspace and stops once aborted", async () => {
    writeFileSync(join(workdir, "workspace.toml"), '[defaults]\ntracker = "github"\n');
    const elsewhere = { DEVINTERN_WORKSPACE_DIR: join(workdir, "missing") };
    expect(await collectWorkspaceReadiness(elsewhere)).toBeNull();
    const controller = new AbortController();
    controller.abort(new Error("budget spent"));
    await expect(
      collectWorkspaceReadiness(elsewhere, { workspaceDir: workdir, signal: controller.signal }),
    ).rejects.toThrow("budget spent");
  });

  test("reads identifiers from workspace.toml", () => {
    const path = join(workdir, "workspace.toml");
    writeFileSync(
      path,
      [
        "[[teams]]",
        'name = "payments"',
        'tracker = "github"',
        'task_query = "label:devintern"',
        'repo = "billing"',
        "",
        "[[repos]]",
        'name = "billing"',
        'remote = "git@github.com:acme/billing.git"',
        "",
      ].join("\n"),
    );
    expect(workspaceIdentifiers(path)).toEqual([
      { text: "git@github.com:acme/billing.git", replacement: "<remote>" },
      { text: "git@github.com:acme/billing", replacement: "<remote>" },
      { text: "acme/billing", replacement: "<repo>" },
      { text: '"billing"', replacement: '"<repo>"' },
      { text: "billing", replacement: "<repo>" },
      { text: '"payments"', replacement: '"<team>"' },
      { text: "payments", replacement: "<team>" },
    ]);
    expect(workspaceIdentifiers(join(workdir, "missing.toml"))).toEqual([]);
  });

  test("masks a self-hosted, nested-group remote in doctor details", async () => {
    const host = "gitlab.secretcorp.internal";
    const remotes = [
      `https://${host}/finance/payments/billing-service.git`,
      `git@${host}:finance/payments/ledger.git`,
    ];
    writeFileSync(
      join(workdir, "workspace.toml"),
      ["[defaults]", 'tracker = "github"', ""]
        .concat(
          remotes.flatMap((remote, i) => [
            "[[repos]]",
            `name = "repo${i}"`,
            `remote = "${remote}"`,
            "",
          ]),
        )
        .join("\n"),
    );
    const readiness = await buildReportReadiness(
      () => collectWorkspaceReadiness({ DEVINTERN_WORKSPACE_DIR: workdir }),
      { cwd: workdir },
    );
    const text = JSON.stringify(readiness);
    expect(text).toContain("<remote>");
    expect(text).not.toContain(host);
    expect(text).not.toContain("finance");
    expect(text).not.toContain("payments");
  });

  test("reports the sandbox decision when sandboxing is off", async () => {
    const verdict = await sandboxVerdict({ AGENT_SANDBOX: "none", AGENT_HARNESS: "claude" });
    expect(verdict.configured).toBe("none");
    expect(verdict.harness).toBe("claude-code");
    expect(verdict.nextRun).toEqual({ kind: "none" });
  });
});
