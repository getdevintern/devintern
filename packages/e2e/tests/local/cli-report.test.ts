import { beforeAll, describe, expect, test } from "bun:test";
import { afterAllCleanup } from "../../helpers/cleanup-hooks";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FixtureWorkspace, cliPath } from "../../helpers/fixture-workspace";
import { freePort } from "../../helpers/free-port";
import { checkedCommand, command } from "../../helpers/process";
import { PtySession, ptyAvailable } from "../../helpers/pty";
import { ReportServerFixture } from "../../helpers/report-server";

interface ReportPayload {
  schema: number;
  reportId: string;
  title: string;
  description: string;
  security?: boolean;
  context?: {
    run?: {
      id?: number;
      taskKey?: string;
      status: string;
    };
    logs?: Array<{ source: string; text: string; lines: number }>;
  };
  readiness?: {
    error?: string;
    checks?: Array<{ id: string; status: string; detail?: string }>;
    sandbox?: { configured: string; harness: string; nextRun: { kind: string } };
  };
}

interface SpoolListEntry {
  id: string;
  status: string;
  url?: string;
}

interface SpoolEntry {
  status: string;
  error?: string;
  receipt?: string;
  url?: string;
  payload: ReportPayload;
}

const builtCli = existsSync(cliPath);
const repositorySlug = "example-owner/example-repo";
const githubToken = `ghp_${"A".repeat(30)}`;
const jiraToken = `jira_${"B".repeat(24)}`;
const urlPassword = "sup3rSecretPassword";
const contactEmail = "leaked-contact@example.test";

/** Parse a JSON document produced by the CLI. */
function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}

/** Names of sensitive values that survived redaction. Never echo the values. */
function leakedNames(serialized: string, values: Array<[string, string]>): string[] {
  return values.filter(([, value]) => serialized.includes(value)).map(([name]) => name);
}

/** Assert the serialized payload contains no raw sensitive value. */
function expectNoLeaks(serialized: string, values: Array<[string, string]>, label: string): void {
  expect(leakedNames(serialized, values), `${label} leaked a sensitive value`).toEqual([]);
}

describe.skipIf(!builtCli)("devintern report", () => {
  let workspace: FixtureWorkspace;
  let logPath: string;

  /** Run the built report command from the fixture checkout. */
  function runReport(args: string[], timeout = 30_000, extraEnv: Record<string, string> = {}) {
    const env: Record<string, string> = {
      ...workspace.env,
      ...extraEnv,
      // The CLI resolves the agent harness even for `report`; pin the same
      // inert fixture agent the task run used instead of the host's CLIs.
      AGENT_CLI_PATH: join(workspace.root, "bin/agent.ts"),
    };
    // The explicit --endpoint is the only destination: never inherit a
    // developer's report URL from the ambient environment.
    delete env.DEVINTERN_REPORT_URL;
    return command([process.execPath, cliPath, "report", ...args], workspace.cwd, env, timeout);
  }

  /** Run the built report command on a terminal, answering each prompt as it appears. */
  async function runInteractive(
    args: string[],
    answers: Array<[prompt: string, reply: string]>,
    extraEnv: Record<string, string> = {},
  ): Promise<{ exitCode: number; output: string }> {
    const env: Record<string, string> = {
      ...workspace.env,
      ...extraEnv,
      AGENT_CLI_PATH: join(workspace.root, "bin/agent.ts"),
    };
    delete env.DEVINTERN_REPORT_URL;
    const session = new PtySession([process.execPath, cliPath, "report", ...args], {
      cwd: workspace.cwd,
      env,
    });
    const deadline = Date.now() + 25_000;
    try {
      let seen = 0;
      for (const [prompt, reply] of answers) {
        while (!session.output.includes(prompt, seen)) {
          if (Date.now() > deadline || session.exitCode !== null) {
            throw new Error(`Prompt "${prompt}" never appeared.\n${session.output}`);
          }
          await Bun.sleep(20);
        }
        seen = session.output.indexOf(prompt, seen) + prompt.length;
        session.write(`${reply}\r`);
      }
      const exitCode = await session.waitForExit(deadline, "devintern report");
      return { exitCode, output: session.output };
    } finally {
      session.close();
    }
  }

  /** Pretend the registry already reported a newer release, so no request is made. */
  function seedNewerRelease(): void {
    const dir = join(workspace.env.HOME, ".devintern");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "update-check.json"),
      JSON.stringify({
        "@getdevintern/code": { checkedAt: Date.now(), latestVersion: "999.0.0" },
      }),
    );
  }

  /** Create a redacted payload and return both the file and its parsed body. */
  async function savePayload(
    path: string,
    title: string,
    endpoint: string,
  ): Promise<{ path: string; payload: ReportPayload }> {
    const result = await runReport([
      "--title",
      title,
      "--body",
      "The deterministic E2E task failed.",
      "--last",
      "--log",
      logPath,
      "--save",
      path,
      "--endpoint",
      endpoint,
    ]);
    expect(result.exitCode, `--save failed: ${result.stderr}`).toBe(0);
    return { path, payload: parseJson<ReportPayload>(readFileSync(path, "utf8")) };
  }

  /** Sensitive values the default report must never contain. */
  function sensitiveValues(): Array<[string, string]> {
    return [
      ["GitHub token", githubToken],
      ["Jira token", jiraToken],
      ["URL password", urlPassword],
      ["absolute checkout path", workspace.cwd],
      ["isolated HOME path", workspace.env.HOME],
      ["repository slug", repositorySlug],
      ["task key", workspace.taskKey],
      ["contact email", contactEmail],
    ];
  }

  beforeAll(async () => {
    workspace = new FixtureWorkspace();
    try {
      const remote = join(workspace.root, "remote.git");
      await checkedCommand(["git", "init", "--bare", remote], workspace.root, workspace.env);
      await workspace.prepare(remote, "test-token", {});

      const failed = await workspace.runTask({ agentMode: "fail" });
      if (failed.exitCode === 0) {
        throw new Error("The fixture task was expected to fail but exited 0");
      }
      const records = workspace.runRecords();
      if (records.length !== 1 || records[0]?.status !== "failed") {
        throw new Error(`Expected one failed run record, got ${JSON.stringify(records)}`);
      }

      // The run used a local bare remote so no hosted API is involved. Point
      // origin at a realistic HTTPS URL afterwards: slug extraction only reads
      // git config, and the report never contacts the remote.
      await workspace.git(
        "remote",
        "set-url",
        "origin",
        `https://github.com/${repositorySlug}.git`,
      );

      logPath = join(workspace.root, "report-secrets.log");
      writeFileSync(
        logPath,
        [
          `github_token=${githubToken}`,
          `jira_token=${jiraToken}`,
          `remote=https://e2e-user:${urlPassword}@example.test/repository`,
          `repository=https://github.com/${repositorySlug}.git`,
          `task ${workspace.taskKey} failed`,
          `path=${workspace.cwd}/src/greeting.ts`,
          `home=${workspace.env.HOME}/.devintern-code/session.json`,
          `contact=${contactEmail}`,
          "",
        ].join("\n"),
      );
    } catch (error) {
      workspace.dispose();
      throw error;
    }
  }, 60_000);

  afterAllCleanup(() => {
    workspace?.dispose();
  });

  test("--print redacts credentials, paths, identifiers, and emails without a request", async () => {
    const server = await ReportServerFixture.start();
    try {
      const result = await runReport([
        "--title",
        "Run failed while implementing the fixture",
        "--body",
        "Expected a passing run, but the task failed.",
        "--last",
        "--log",
        logPath,
        "--print",
        "--endpoint",
        server.endpoint,
      ]);
      expect(result.exitCode, `--print failed: ${result.stderr}`).toBe(0);

      const payload = parseJson<ReportPayload>(result.stdout);
      expect(payload.schema).toBe(1);
      expect(payload.context?.run?.status).toBe("failed");

      const log = payload.context?.logs?.find((entry) => entry.source === "report-secrets.log");
      expect(log, "the requested log was not attached").toBeDefined();
      expect(log?.text).toContain("<repo>");
      expect(log?.text).toContain("<task>");
      expect(log?.text).toContain("<email>");
      expect(log?.text).toContain("[redacted]");

      expectNoLeaks(JSON.stringify(payload), sensitiveValues(), "default preview");
      expect(payload.context?.run?.taskKey).toBeUndefined();
      expect(server.requests).toHaveLength(0);
    } finally {
      server.dispose();
    }
  }, 30_000);

  test("--share-identifiers keeps the task key and repository slug but not secrets or paths", async () => {
    const server = await ReportServerFixture.start();
    try {
      const result = await runReport([
        "--title",
        "Share identifiers",
        "--body",
        "Include the task and repository for triage.",
        "--last",
        "--log",
        logPath,
        "--share-identifiers",
        "--print",
        "--endpoint",
        server.endpoint,
      ]);
      expect(result.exitCode, `--share-identifiers --print failed: ${result.stderr}`).toBe(0);

      const payload = parseJson<ReportPayload>(result.stdout);
      const serialized = JSON.stringify(payload);
      expect(serialized).toContain(workspace.taskKey);
      expect(serialized).toContain(repositorySlug);
      expect(payload.context?.run?.taskKey).toBe(workspace.taskKey);

      const stillSensitive = sensitiveValues().filter(
        ([name]) => name !== "repository slug" && name !== "task key",
      );
      expectNoLeaks(serialized, stillSensitive, "shared-identifier preview");
      expect(server.requests).toHaveLength(0);
    } finally {
      server.dispose();
    }
  }, 30_000);

  test("--save writes an owner-only payload without a request", async () => {
    const server = await ReportServerFixture.start();
    try {
      const savedPath = join(workspace.root, "saved-report.json");
      // A stale world-readable file must be tightened, not trusted.
      writeFileSync(savedPath, "stale payload\n", { mode: 0o644 });
      chmodSync(savedPath, 0o644);
      expect(statSync(savedPath).mode & 0o777).toBe(0o644);

      const saved = await savePayload(savedPath, "Saved report", server.endpoint);

      expect(statSync(savedPath).mode & 0o777).toBe(0o600);
      expect(saved.payload.context?.run?.status).toBe("failed");
      expectNoLeaks(JSON.stringify(saved.payload), sensitiveValues(), "saved payload");
      expect(server.requests).toHaveLength(0);
    } finally {
      server.dispose();
    }
  }, 30_000);

  test("--from posts the saved payload and records a submitted spool entry", async () => {
    const server = await ReportServerFixture.start();
    try {
      server.respond(201, {
        id: "receipt-1",
        url: "https://devintern.test/reports/receipt-1",
        receipt: "receipt-1",
      });
      const savedPath = join(workspace.root, "submit-report.json");
      const saved = await savePayload(savedPath, "Submitted report", server.endpoint);

      const submit = await runReport([
        "--from",
        savedPath,
        "--endpoint",
        server.endpoint,
        "--yes",
        "--json",
      ]);
      expect(submit.exitCode, `--from failed: ${submit.stderr}`).toBe(0);
      const receipt = parseJson<{ ok: boolean; id: string; receipt?: string }>(submit.stdout);
      expect(receipt.ok).toBe(true);
      expect(receipt.id).toBe("receipt-1");
      expect(receipt.receipt).toBe("receipt-1");

      expect(server.requests).toHaveLength(1);
      expect(parseJson<ReportPayload>(server.requests[0]!.body)).toEqual(saved.payload);

      const list = await runReport(["list", "--json"]);
      expect(list.exitCode).toBe(0);
      const listed = parseJson<SpoolListEntry[]>(list.stdout).find(
        (entry) => entry.id === saved.payload.reportId,
      );
      expect(listed).toMatchObject({
        id: saved.payload.reportId,
        status: "submitted",
        url: "https://devintern.test/reports/receipt-1",
      });

      const show = await runReport(["show", saved.payload.reportId, "--json"]);
      expect(show.exitCode).toBe(0);
      const entry = parseJson<SpoolEntry>(show.stdout);
      expect(entry.status).toBe("submitted");
      expect(entry.receipt).toBe("receipt-1");
    } finally {
      server.dispose();
    }
  }, 30_000);

  test("a rejected submission is spooled with its error and can be retried with --from", async () => {
    const server = await ReportServerFixture.start();
    try {
      const savedPath = join(workspace.root, "rejected-report.json");
      const saved = await savePayload(savedPath, "Rejected report", server.endpoint);

      server.respond(500, { error: "simulated rejection" });
      const rejected = await runReport([
        "--from",
        savedPath,
        "--endpoint",
        server.endpoint,
        "--yes",
        "--json",
      ]);
      expect(rejected.exitCode).not.toBe(0);
      const failure = parseJson<{ ok: boolean; error: string; savedPath: string }>(rejected.stdout);
      expect(failure.ok).toBe(false);
      expect(failure.error).toContain("500");
      expect(failure.error).toContain("simulated rejection");
      expect(existsSync(failure.savedPath)).toBe(true);

      const list = await runReport(["list", "--json"]);
      expect(list.exitCode).toBe(0);
      const listed = parseJson<SpoolListEntry[]>(list.stdout).find(
        (entry) => entry.id === saved.payload.reportId,
      );
      expect(listed?.status).toBe("pending");

      const show = await runReport(["show", saved.payload.reportId, "--json"]);
      expect(show.exitCode).toBe(0);
      const entry = parseJson<SpoolEntry>(show.stdout);
      expect(entry.status).toBe("pending");
      expect(entry.error).toContain("simulated rejection");

      server.respond(200, {
        id: "retry-receipt",
        url: "https://devintern.test/reports/retry-receipt",
        receipt: "retry-receipt",
      });
      const retry = await runReport([
        "--from",
        failure.savedPath,
        "--endpoint",
        server.endpoint,
        "--yes",
        "--json",
      ]);
      expect(retry.exitCode, `retry failed: ${retry.stderr}`).toBe(0);
      const receipt = parseJson<{ ok: boolean; id: string }>(retry.stdout);
      expect(receipt.ok).toBe(true);
      expect(receipt.id).toBe("retry-receipt");
      expect(server.requests).toHaveLength(2);

      const showAfterRetry = await runReport(["show", saved.payload.reportId, "--json"]);
      expect(showAfterRetry.exitCode).toBe(0);
      const retried = parseJson<SpoolEntry>(showAfterRetry.stdout);
      expect(retried.status).toBe("submitted");
      expect(retried.receipt).toBe("retry-receipt");
      expect(retried.error).toBeUndefined();
    } finally {
      server.dispose();
    }
  }, 30_000);

  test("an unreachable endpoint fails and leaves the report pending with its error", async () => {
    // Bind then release a loopback port so nothing is listening at the endpoint.
    const offlineServer = await ReportServerFixture.start();
    const offlineEndpoint = offlineServer.endpoint;
    offlineServer.dispose();

    const savedPath = join(workspace.root, "offline-report.json");
    const saved = await savePayload(savedPath, "Offline report", offlineEndpoint);

    const result = await runReport([
      "--from",
      savedPath,
      "--endpoint",
      offlineEndpoint,
      "--yes",
      "--json",
    ]);
    expect(result.exitCode, `offline submit unexpectedly succeeded: ${result.stderr}`).toBe(1);
    const failure = parseJson<{ ok: boolean; error: string; savedPath: string }>(result.stdout);
    expect(failure.ok).toBe(false);
    expect(failure.error).toContain("Could not reach");
    expect(failure.error).toContain(offlineEndpoint);
    expect(existsSync(failure.savedPath)).toBe(true);

    const show = await runReport(["show", saved.payload.reportId, "--json"]);
    expect(show.exitCode).toBe(0);
    const entry = parseJson<SpoolEntry>(show.stdout);
    expect(entry.status).toBe("pending");
    expect(entry.error).toContain("Could not reach");
  }, 30_000);

  test("missing input and missing confirmation exit 2 without sending", async () => {
    const server = await ReportServerFixture.start();
    try {
      const missingTitle = await runReport(["--body", "No title", "--print"]);
      expect(missingTitle.exitCode).toBe(2);
      expect(missingTitle.stderr).toContain("title is required");

      const missingDescription = await runReport(["--title", "No description", "--print"]);
      expect(missingDescription.exitCode).toBe(2);
      expect(missingDescription.stderr).toContain("description is required");

      const savedPath = join(workspace.root, "confirmation-report.json");
      const saved = await savePayload(savedPath, "Needs confirmation", server.endpoint);
      const noConfirmation = await runReport([
        "--from",
        savedPath,
        "--endpoint",
        server.endpoint,
        "--json",
      ]);
      expect(noConfirmation.exitCode).toBe(2);
      expect(noConfirmation.stderr).toContain("Refusing to submit without confirmation");
      expect(saved.payload.reportId).toBeTruthy();
      expect(server.requests).toHaveLength(0);
    } finally {
      server.dispose();
    }
  }, 30_000);

  test("--security flags the payload and says it is handled privately", async () => {
    const result = await runReport([
      "--title",
      "Token exposed",
      "--body",
      "Token exposed",
      "--security",
      "--print",
    ]);
    expect(result.exitCode, `--security --print failed: ${result.stderr}`).toBe(0);
    expect(parseJson<ReportPayload>(result.stdout).security).toBe(true);
    expect(result.stderr).toContain("handled privately");
    expect(result.stderr).toContain("only repeats the title");
  }, 30_000);

  test("--yes suggests upgrading for ordinary reports but not security reports", async () => {
    const server = await ReportServerFixture.start();
    try {
      seedNewerRelease();
      const args = ["--title", "Old CLI", "--body", "Broken.", "--last", "--yes"];
      const submit = [...args, "--email", "me@example.test", "--endpoint", server.endpoint];
      server.respond(201, { id: "hint-1" });

      const ordinary = await runReport(submit, 30_000, { DEVINTERN_NO_UPDATE: "0" });
      expect(ordinary.exitCode, ordinary.stderr).toBe(0);
      expect(ordinary.stdout).toContain("latest is 999.0.0");
      expect(ordinary.stdout).not.toContain("Attach this run?");

      const security = await runReport([...submit, "--security"], 30_000, {
        DEVINTERN_NO_UPDATE: "0",
      });
      expect(security.exitCode, security.stderr).toBe(0);
      expect(security.stdout).not.toContain("latest is 999.0.0");
      expect(server.requests).toHaveLength(2);
    } finally {
      server.dispose();
    }
  }, 30_000);

  test.skipIf(!ptyAvailable)(
    "an interactive report asks about security, prompts with a template, and confirms the run",
    async () => {
      const server = await ReportServerFixture.start();
      try {
        server.respond(201, { id: "interactive-1" });
        const result = await runInteractive(
          ["--last", "--email", "me@example.test", "--endpoint", server.endpoint],
          [
            ["Title: ", "Task run fails"],
            ["Is this a security issue? (y/N)", "y"],
            ["Description (end with a line", "It failed.\r."],
            ["Attach this run? It should be related to the problem (Y/n)", "n"],
            ["Send? (Y/n)", "y"],
          ],
        );
        expect(result.exitCode, result.output).toBe(0);
        expect(result.output).toContain("handled privately");
        expect(result.output).toContain("Affected component or behavior");
        expect(result.output).toContain("The description is very short");
        expect(result.output).toContain("status: failed");
        expect(result.output).toContain("started: ");
        expect(result.output).toContain("Run not attached.");

        const payload = parseJson<ReportPayload>(server.requests[0]!.body);
        expect(payload.security).toBe(true);
        expect(payload.context?.run).toBeUndefined();
      } finally {
        server.dispose();
      }
    },
    30_000,
  );

  test.skipIf(!ptyAvailable)(
    "an interactive report attaches the confirmed run, and --run needs no confirmation",
    async () => {
      const server = await ReportServerFixture.start();
      try {
        server.respond(201, { id: "interactive-2" });
        const common = [
          "--title",
          "Task run fails",
          "--body",
          "It failed.",
          "--email",
          "me@example.test",
          "--endpoint",
          server.endpoint,
        ];
        const security: [string, string] = ["Is this a security issue? (y/N)", ""];
        const send: [string, string] = ["Send? (Y/n)", "y"];

        const confirmed = await runInteractive(
          [...common, "--last"],
          [security, ["Attach this run?", ""], send],
        );
        expect(confirmed.exitCode, confirmed.output).toBe(0);

        const runId = parseJson<ReportPayload>(server.requests[0]!.body).context?.run?.id;
        expect(runId).toBeDefined();
        const explicit = await runInteractive(
          [...common, "--run", String(runId)],
          [security, send],
        );
        expect(explicit.exitCode, explicit.output).toBe(0);
        expect(explicit.output).not.toContain("Attach this run?");

        for (const request of server.requests) {
          const payload = parseJson<ReportPayload>(request.body);
          expect(payload.context?.run?.status).toBe("failed");
          expect(payload.security).toBeUndefined();
        }
        expect(server.requests).toHaveLength(2);
      } finally {
        server.dispose();
      }
    },
    30_000,
  );

  test("a worker workspace adds redacted offline readiness and the sandbox verdict", async () => {
    // A separate workspace home so the other cases keep the plain-checkout shape.
    const workspaceDir = join(workspace.root, "worker-home");
    mkdirSync(workspaceDir, { recursive: true });
    const privateSlug = "acme-private/billing-service";
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      [
        "[[teams]]",
        'name = "payments-squad"',
        'tracker = "github"',
        'task_query = "label:devintern"',
        'repo = "billing-service"',
        "",
        "[[repos]]",
        'name = "billing-service"',
        `remote = "https://github.com/${privateSlug}.git"`,
        "",
      ].join("\n"),
    );
    writeFileSync(join(workspaceDir, ".env"), `GITHUB_TOKEN=${githubToken}\n`);

    const result = await runReport(
      ["--title", "Worker idle", "--body", "Nothing is picked up.", "--no-logs", "--print"],
      30_000,
      // The readiness checks probe the dashboard port: never the default one.
      { DEVINTERN_WORKSPACE_DIR: workspaceDir, DASHBOARD_PORT: String(await freePort()) },
    );
    expect(result.exitCode, `--print failed: ${result.stderr}`).toBe(0);
    const payload = parseJson<ReportPayload>(result.stdout);
    expect(payload.schema).toBe(1);
    const readiness = payload.readiness;
    expect(readiness?.error, "readiness failed to compute").toBeUndefined();
    const ids = readiness?.checks?.map((check) => check.id) ?? [];
    expect(ids).toContain("workspace-config");
    expect(ids).toContain("sandbox");
    // Offline: the license and repository probes are skipped, not run.
    expect(readiness?.checks?.find((check) => check.id === "entitlement")?.detail).toContain(
      "--offline",
    );
    expect(readiness?.sandbox).toMatchObject({
      configured: "none",
      harness: "claude-code",
      nextRun: { kind: "none" },
    });

    const serialized = JSON.stringify(payload);
    expectNoLeaks(
      serialized,
      [
        ["GitHub token", githubToken],
        ["private repository slug", privateSlug],
        ["team name", '"payments-squad"'],
        ["isolated HOME path", workspace.env.HOME],
      ],
      "readiness",
    );
    // Bare names too: doctor details can print a work-source, repo, or team
    // name without quotes (`payments-squad: skipped (--offline)`).
    expectNoLeaks(
      JSON.stringify(readiness),
      [
        ["bare team name", "payments-squad"],
        ["bare repo name", "billing-service"],
      ],
      "readiness",
    );
    expect(JSON.stringify(readiness)).toContain("<team>");
  }, 30_000);
});
