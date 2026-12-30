/**
 * `devintern worker connect`: argument validation and the Sentry target,
 * fully offline.
 *
 * The built CLI runs against a temp workspace created through the real
 * `worker scaffold` + `worker add-repo` path. Relay and API base URLs point at
 * a loopback recorder that must see zero requests; Sentry is the in-process
 * `FakeSentryServer`. Interactive Sentry connect refuses non-TTY stdin, so its
 * prompts are driven through a Bun pseudo-terminal rather than by importing
 * internals to bypass the TTY check; the flag-driven `--org`/`--project` mode
 * needs no terminal and runs over plain pipes.
 *
 * Relay targets need a signed-in session and are not covered here: `status` is
 * in `worker-connect-status.test.ts`, `gitlab` in the live relay suite.
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { cliPath } from "../../helpers/fixture-workspace";
import { checkedCommand, command } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";
import { startCapabilitiesRelay } from "../../helpers/capabilities-relay";
import { FakeSentryServer } from "../../providers/fake-sentry";

const cliTest = test.skipIf(!existsSync(cliPath));

/**
 * Bun >= 1.3.5 spawns children on a pseudo-terminal (`Bun.spawn({ terminal })`).
 * The repo pins Bun 1.4, so this only skips on platforms without PTY support
 * (Windows), where the interactive Sentry flow cannot be exercised end to end.
 */
const ptyAvailable = typeof Bun.Terminal === "function" && process.platform !== "win32";
if (!ptyAvailable) {
  console.warn(
    "worker-connect: skipping interactive Sentry connect cases; Bun pseudo-terminal support is unavailable on this platform.",
  );
}
const ptyTest = test.skipIf(!existsSync(cliPath) || !ptyAvailable);

// Dedicated fixture credentials: never real, and never printed by assertions.
const FIXTURE_TOKEN = "e2e-sentry-fixture-token-7f3a9c";
const BAD_TOKEN = "e2e-sentry-rejected-token-0b41d2";
const ORG = "e2e-org";
const PROJECT = "e2e-project";

const WORKER_CONNECT_TARGETS = [
  "github",
  "gitlab",
  "linear",
  "asana",
  "trello",
  "azure-devops",
  "jira",
  "sentry",
  "datadog",
  "status",
];

/** Loopback HTTP server that records every request it receives. */
class RequestRecorder {
  readonly requests: string[] = [];
  private readonly server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      this.requests.push(`${request.method} ${new URL(request.url).pathname}`);
      return new Response("unexpected request in offline worker-connect test", { status: 500 });
    },
  });

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }
}

interface SeededRepository {
  remoteDir: string;
  repoDir: string;
  repoName: string;
}

/** One test's isolated workspace plus every resource it owns. */
class ConnectFixture {
  readonly root = mkdtempSync(join(tmpdir(), "devintern-e2e-worker-connect-"));
  readonly recorder = new RequestRecorder();
  readonly env: Record<string, string>;
  readonly workspaceDir: string;
  readonly configPath: string;
  readonly envPath: string;
  private readonly releases: Array<() => void | Promise<void>> = [];

  constructor() {
    this.own(() => rmSync(this.root, { recursive: true, force: true }));
    this.own(() => this.recorder.stop());
    this.env = {
      ...isolatedEnvironment(this.root),
      WORKER_RELAY_URL: this.recorder.url,
      DEVINTERN_API_BASE: this.recorder.url,
    };
    this.workspaceDir = this.env.DEVINTERN_WORKSPACE_DIR!;
    this.configPath = join(this.workspaceDir, "workspace.toml");
    this.envPath = join(this.workspaceDir, ".env");
  }

  /** Record a cleanup step; steps run in reverse order of registration. */
  own(release: () => void | Promise<void>): void {
    this.releases.push(release);
  }

  /** Start a fake Sentry owned by this fixture. */
  sentry(options: ConstructorParameters<typeof FakeSentryServer>[0] = {}): FakeSentryServer {
    const sentry = new FakeSentryServer({ organization: ORG, project: PROJECT, ...options });
    this.own(() => sentry.stop());
    return sentry;
  }

  /** Release every owned resource, attempting all steps even if one fails. */
  async release(): Promise<void> {
    const errors: unknown[] = [];
    for (const release of [...this.releases].reverse()) {
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "worker-connect cleanup failed");
  }

  run(
    args: string[],
    cwd: string = this.root,
    env: Record<string, string> = {},
  ): Promise<CommandResult> {
    return command([process.execPath, cliPath, ...args], cwd, { ...this.env, ...env });
  }

  /** `worker scaffold` plus one `worker add-repo` per name: the documented bootstrap path. */
  async bootstrap(repoNames: string[] = ["acme-app"]): Promise<SeededRepository[]> {
    const scaffold = await this.run(["worker", "scaffold"]);
    expect(scaffold.exitCode, scaffold.stderr).toBe(0);
    const repos: SeededRepository[] = [];
    for (const name of repoNames) {
      const repo = await this.seedRepository(name);
      const added = await this.run(["worker", "add-repo"], repo.repoDir);
      expect(added.exitCode, added.stderr).toBe(0);
      repos.push(repo);
    }
    const configured = (Bun.TOML.parse(readFileSync(this.configPath, "utf8")) as WorkspaceToml)
      .repos;
    expect(configured?.map((repo) => repo.name)).toEqual(repoNames);
    return repos;
  }

  /** Bare remote plus a checkout whose origin points at it. */
  private async seedRepository(name: string): Promise<SeededRepository> {
    const remoteDir = join(this.root, "remotes", `${name}.git`);
    mkdirSync(dirname(remoteDir), { recursive: true });
    await checkedCommand(
      ["git", "init", "--bare", "--initial-branch", "main", remoteDir],
      this.root,
      this.env,
    );
    const repoDir = join(this.root, "checkouts", name);
    mkdirSync(repoDir, { recursive: true });
    await checkedCommand(["git", "init", "--initial-branch", "main"], repoDir, this.env);
    writeFileSync(join(repoDir, "README.md"), "# Fixture\n");
    await checkedCommand(["git", "add", "."], repoDir, this.env);
    await checkedCommand(["git", "commit", "-m", "Initial commit"], repoDir, this.env);
    await checkedCommand(["git", "remote", "add", "origin", remoteDir], repoDir, this.env);
    await checkedCommand(["git", "push", "--set-upstream", "origin", "main"], repoDir, this.env);
    return { remoteDir, repoDir, repoName: name };
  }

  /**
   * Hashes of workspace.toml and .env plus the file list under `env/`, the
   * only places Sentry connect writes. Compared before and after a command.
   */
  snapshot(): Record<string, string> {
    const hash = (path: string) =>
      existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "absent";
    const envDir = join(this.workspaceDir, "env");
    return {
      "workspace.toml": hash(this.configPath),
      ".env": hash(this.envPath),
      "env/": existsSync(envDir) ? readdirSync(envDir).sort().join(",") : "absent",
    };
  }

  errorMonitors(): ErrorMonitorToml[] {
    const parsed = Bun.TOML.parse(readFileSync(this.configPath, "utf8")) as WorkspaceToml;
    return parsed.error_monitors ?? [];
  }

  /**
   * Run the CLI on a pseudo-terminal, answering each prompt once it appears.
   * PTY output merges stdout and stderr; ANSI sequences are stripped.
   */
  async runInTerminal(
    args: string[],
    answers: Array<[prompt: string, answer: string]>,
    options: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<{ exitCode: number; output: string }> {
    let raw = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn([process.execPath, cliPath, ...args], {
      cwd: options.cwd ?? this.root,
      env: { ...this.env, ...options.env },
      terminal: {
        cols: 200,
        rows: 50,
        data: (_terminal, data) => {
          raw += decoder.decode(data, { stream: true });
        },
      },
    });
    this.own(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.terminal?.close();
    });

    const deadline = Date.now() + 60_000;
    let consumed = 0;
    for (const [prompt, answer] of answers) {
      for (;;) {
        const index = stripAnsi(raw).indexOf(prompt, consumed);
        if (index !== -1) {
          consumed = index + prompt.length;
          break;
        }
        if (child.exitCode !== null || Date.now() > deadline) {
          // The transcript never contains a credential at this point unless
          // the CLI echoed one, which is itself the failure being reported.
          throw new Error(
            `Prompt "${prompt}" never appeared (exit ${child.exitCode}).\n${redact(stripAnsi(raw))}`,
          );
        }
        await Bun.sleep(20);
      }
      child.terminal!.write(`${answer}\r`);
    }

    const exitCode = await Promise.race([
      child.exited,
      Bun.sleep(Math.max(deadline - Date.now(), 1)).then(() => {
        child.kill("SIGKILL");
        throw new Error(`worker connect did not exit.\n${redact(stripAnsi(raw))}`);
      }),
    ]);
    // Let the PTY drain the final lines written just before exit.
    await Bun.sleep(100);
    child.terminal?.close();
    return { exitCode, output: stripAnsi(raw) };
  }
}

interface WorkspaceToml {
  repos?: Array<{ name: string; remote: string }>;
  error_monitors?: ErrorMonitorToml[];
}

interface ErrorMonitorToml {
  id: string;
  provider: string;
  repo: string;
  organization: string;
  project: string;
  base_url?: string;
  query?: string;
  env_file?: string;
}

function stripAnsi(value: string): string {
  // oxlint-disable-next-line no-control-regex -- terminal escape sequences are the input here
  return value.replace(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g, "").replace(/\r/g, "");
}

function redact(value: string): string {
  return value.replaceAll(FIXTURE_TOKEN, "[fixture-token]").replaceAll(BAD_TOKEN, "[bad-token]");
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Prompts in `runWorkerSentrySetup` order, answered for the fake. */
function sentryAnswers(
  sentry: FakeSentryServer,
  token?: string,
  projects: string = PROJECT,
): Array<[prompt: string, answer: string]> {
  const answers: Array<[string, string]> = [
    ["Sentry URL [https://sentry.io]: ", sentry.url],
    ["Sentry organization slug: ", ORG],
    ["Sentry project slug (separate several with commas): ", projects],
    ["Sentry search filter (optional, e.g. environment:production): ", ""],
  ];
  if (token !== undefined) answers.push(["Sentry auth token (input hidden): ", token]);
  return answers;
}

const validationCases: Array<{
  name: string;
  args: (fixture: ConnectFixture) => string[];
  error: string;
}> = [
  {
    name: "unsupported target",
    args: () => ["bogus"],
    error:
      "Unsupported connect target 'bogus'. Available: github, gitlab, linear, asana, trello, azure-devops, jira, sentry, datadog, status.",
  },
  {
    name: "--team with status",
    args: () => ["status", "--team", "eng"],
    error: "--team is only valid for the GitHub and tracker connect targets.",
  },
  {
    name: "--team with sentry",
    args: () => ["sentry", "--team", "eng"],
    error: "--team is only valid for the GitHub and tracker connect targets.",
  },
  {
    name: "--repo with a target that has no error monitors",
    args: () => ["github", "--repo", "acme-app"],
    error: "--repo is only valid for Sentry and Datadog connect.",
  },
  {
    name: "--disconnect with a target that has no connection to remove",
    args: () => ["linear", "--disconnect"],
    error: "--disconnect is only valid for the GitLab, Jira and Sentry connect targets.",
  },
  {
    name: "--site with a target that has no site",
    args: () => ["linear", "--site", "acme.atlassian.net"],
    error: "--site is only valid for the Jira and Datadog connect targets.",
  },
  {
    name: "--api-token with a non-jira target",
    args: () => ["linear", "--api-token"],
    error: "--api-token is only valid for the Jira connect target.",
  },
  {
    name: "--disconnect with a Jira OAuth flag",
    args: () => ["jira", "--disconnect", "--status"],
    error: "--disconnect and --status cannot be combined.",
  },
  {
    name: "--disconnect with a Sentry auth-token flag",
    args: () => ["sentry", "--disconnect", "--token"],
    error: "--disconnect and --token cannot be combined.",
  },
  {
    name: "--workspace pointing at a missing file",
    args: (fixture) => ["status", "--workspace", join(fixture.root, "missing", "workspace.toml")],
    error: "", // Built per fixture below; the path is part of the message.
  },
];

for (const validation of validationCases) {
  cliTest(
    `worker connect rejects ${validation.name} without mutating the workspace or using the network`,
    async () => {
      const fixture = new ConnectFixture();
      try {
        await fixture.bootstrap();
        const before = fixture.snapshot();

        const args = validation.args(fixture);
        const result = await fixture.run(["worker", "connect", ...args]);
        const expectedError =
          validation.error ||
          `No workspace found at ${join(fixture.root, "missing", "workspace.toml")}. Run \`devintern worker init\` first.`;

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`❌ ${expectedError}`);
        expect(fixture.snapshot()).toEqual(before);
        expect(fixture.recorder.requests).toEqual([]);
      } finally {
        await fixture.release();
      }
    },
    60_000,
  );
}

cliTest(
  "worker connect --help lists every target without touching the network",
  async () => {
    const fixture = new ConnectFixture();
    try {
      const result = await fixture.run(["worker", "connect", "--help"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("Usage: devintern worker connect [target] [options]");
      for (const target of WORKER_CONNECT_TARGETS) {
        expect(result.stdout).toMatch(new RegExp(`^  ${target} +\\S`, "m"));
      }
      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  30_000,
);

cliTest(
  "worker connect sentry refuses non-TTY stdin and writes nothing",
  async () => {
    const fixture = new ConnectFixture();
    try {
      await fixture.bootstrap();
      const before = fixture.snapshot();
      const sentry = fixture.sentry();

      // `command` pipes stdout/stderr and gives the child no terminal stdin.
      const result = await fixture.run(["worker", "connect", "sentry"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        "❌ 'devintern worker connect sentry' is interactive; run it in a terminal, or pass --org <slug> --project <slug>",
      );
      expect(result.stderr).toContain("--env-file <path> (mode 0600)");
      expect(result.stdout).not.toContain("Sentry URL");
      expect(fixture.snapshot()).toEqual(before);
      expect(sentry.listRequests).toEqual([]);
      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  60_000,
);

cliTest(
  "worker connect sentry --json works without a terminal: token from a 0600 --env-file, monitor and token file written",
  async () => {
    const fixture = new ConnectFixture();
    try {
      const [repo] = await fixture.bootstrap();
      const sentry = fixture.sentry({ expectedToken: FIXTURE_TOKEN });
      const tokenInput = join(fixture.root, "sentry-input.env");
      writeFileSync(tokenInput, `SENTRY_AUTH_TOKEN=${FIXTURE_TOKEN}\n`, { mode: 0o600 });
      const args = [
        "worker",
        "connect",
        "sentry",
        "--org",
        ORG,
        "--project",
        PROJECT,
        "--sentry-url",
        sentry.url,
        "--env-file",
        tokenInput,
        "--json",
      ];

      const result = await fixture.run(args);

      expect(result.exitCode, redact(result.stderr)).toBe(0);
      const doc = JSON.parse(result.stdout) as {
        schema: string;
        result: string;
        monitors: Array<{ id: string; action: string; repo: string; envFile: string }>;
      };
      expect(doc).toMatchObject({
        schema: "devintern.worker-connect",
        result: "connected",
        monitors: [{ action: "added", repo: repo!.repoName }],
      });
      expect(occurrences(result.stdout + result.stderr, FIXTURE_TOKEN)).toBe(0);
      const tokenFile = join(fixture.workspaceDir, doc.monitors[0]!.envFile);
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      expect(readFileSync(tokenFile, "utf8")).toBe(`SENTRY_AUTH_TOKEN=${FIXTURE_TOKEN}\n`);
      expect(fixture.errorMonitors()).toHaveLength(1);
      expect(sentry.receivedBearer(FIXTURE_TOKEN)).toBe(true);

      // A second run needs --yes; the stored monitor is not duplicated.
      const again = await fixture.run(args);
      expect(again.exitCode).toBe(1);
      expect(JSON.parse(again.stdout)).toMatchObject({ code: "monitor_exists" });
      const refreshed = await fixture.run([...args, "--yes"]);
      expect(refreshed.exitCode, redact(refreshed.stderr)).toBe(0);
      expect(JSON.parse(refreshed.stdout).monitors[0].action).toBe("updated");
      expect(fixture.errorMonitors()).toHaveLength(1);
      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  60_000,
);

cliTest(
  "worker connect sentry refuses a group-readable --env-file and takes the token only from the environment or that file",
  async () => {
    const fixture = new ConnectFixture();
    try {
      await fixture.bootstrap();
      const sentry = fixture.sentry({ expectedToken: FIXTURE_TOKEN });
      const before = fixture.snapshot();
      const tokenInput = join(fixture.root, "loose.env");
      writeFileSync(tokenInput, `SENTRY_AUTH_TOKEN=${FIXTURE_TOKEN}\n`, { mode: 0o644 });
      const base = ["worker", "connect", "sentry", "--org", ORG, "--project", PROJECT, "--json"];

      const loose = await fixture.run([
        ...base,
        "--sentry-url",
        sentry.url,
        "--env-file",
        tokenInput,
      ]);
      expect(loose.exitCode).toBe(1);
      expect(JSON.parse(loose.stdout)).toMatchObject({ code: "env_file_unreadable" });
      expect(occurrences(loose.stdout + loose.stderr, FIXTURE_TOKEN)).toBe(0);

      const asFlag = await fixture.run([...base, "--token", FIXTURE_TOKEN]);
      expect(asFlag.exitCode).toBe(1);
      expect(asFlag.stdout + asFlag.stderr).toContain("never accepted as flags");

      const noToken = await fixture.run([...base, "--sentry-url", sentry.url]);
      expect(noToken.exitCode).toBe(1);
      expect(JSON.parse(noToken.stdout)).toMatchObject({ code: "missing_token" });

      expect(fixture.snapshot()).toEqual(before);
      expect(sentry.listRequests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  60_000,
);

cliTest(
  "worker connect --json without a sign-in is action_required with the sign-in step and registers nothing",
  async () => {
    const fixture = new ConnectFixture();
    try {
      await fixture.bootstrap();
      // Only a relay with Linear sign-in gets as far as asking for the DevIntern one.
      const relay = startCapabilitiesRelay(true);
      fixture.own(() => relay.cleanup());
      fixture.env.WORKER_RELAY_URL = relay.url;

      const result = await fixture.run(["worker", "connect", "linear", "--json"]);

      expect(result.exitCode, result.stdout + result.stderr).toBe(2);
      const doc = JSON.parse(result.stdout) as {
        result: string;
        nextSteps: Array<{ id: string; command: string }>;
      };
      expect(doc).toMatchObject({
        schema: "devintern.worker-connect",
        target: "linear",
        result: "action_required",
      });
      expect(doc.nextSteps[0]).toMatchObject({ id: "sign-in" });
      expect(doc.nextSteps[0]!.command).toMatch(
        /worker login( --workspace \S+)? github --no-wait --json$/,
      );
      expect(fixture.recorder.requests).toEqual([]);

      const status = await fixture.run(["worker", "connect", "github", "--status", "--json"]);
      expect(status.exitCode).toBe(2);
      expect(JSON.parse(status.stdout).result).toBe("action_required");
    } finally {
      await fixture.release();
    }
  },
  60_000,
);

cliTest(
  "worker connect jira --json without a sign-in is action_required with the sign-in step and registers nothing",
  async () => {
    const fixture = new ConnectFixture();
    try {
      await fixture.bootstrap();
      // Only a relay with Jira sign-in gets as far as asking for the DevIntern one.
      const relay = startCapabilitiesRelay(false, true);
      fixture.own(() => relay.cleanup());
      fixture.env.WORKER_RELAY_URL = relay.url;

      const result = await fixture.run(["worker", "connect", "jira", "--json"]);

      expect(result.exitCode, result.stdout + result.stderr).toBe(2);
      const doc = JSON.parse(result.stdout) as {
        result: string;
        code: string;
        nextSteps: Array<{ id: string }>;
      };
      expect(doc).toMatchObject({
        target: "jira",
        result: "action_required",
        code: "not_signed_in",
      });
      expect(doc.nextSteps[0]).toMatchObject({ id: "sign-in" });
      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  60_000,
);

ptyTest(
  "worker connect sentry validates against Sentry, writes one monitor plus a 0600 token file, and is idempotent",
  async () => {
    const fixture = new ConnectFixture();
    try {
      const [repo] = await fixture.bootstrap();
      const sentry = fixture.sentry({ expectedToken: FIXTURE_TOKEN });

      const first = await fixture.runInTerminal(
        ["worker", "connect", "sentry", "--token"],
        sentryAnswers(sentry, FIXTURE_TOKEN),
      );
      expect(first.exitCode, redact(first.output)).toBe(0);
      expect(first.output).toContain(
        `✅ Sentry access works: ${sentry.seededIssueCount} unresolved issue(s) currently match.`,
      );
      expect(sentry.unexpectedRequests).toEqual([]);
      expect(sentry.rejectedAuthCount).toBe(0);
      expect(sentry.listRequests).toHaveLength(1);
      expect(sentry.listRequests[0]).toMatchObject({
        organization: ORG,
        project: PROJECT,
        query: "is:unresolved",
      });
      expect(sentry.receivedBearer(FIXTURE_TOKEN)).toBe(true);

      const monitors = fixture.errorMonitors();
      expect(monitors).toHaveLength(1);
      expect(monitors[0]).toMatchObject({
        provider: "sentry",
        repo: repo!.repoName,
        organization: ORG,
        project: PROJECT,
        base_url: sentry.url,
      });
      const config = readFileSync(fixture.configPath, "utf8");
      expect(config.includes(FIXTURE_TOKEN)).toBe(false);
      expect(readFileSync(fixture.envPath, "utf8").includes(FIXTURE_TOKEN)).toBe(false);

      const tokenFile = join(fixture.workspaceDir, monitors[0]!.env_file!);
      expect(first.output).toContain(`💾 Added [[error_monitors]] "${monitors[0]!.id}"`);
      expect(first.output).toContain(`🔐 Stored its token in ${tokenFile} (mode 0600).`);
      expect(existsSync(tokenFile)).toBe(true);
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      expect(readFileSync(tokenFile, "utf8") === `SENTRY_AUTH_TOKEN=${FIXTURE_TOKEN}\n`).toBe(true);

      // The token prompt hides its input, and the CLI's own log lines must
      // not repeat it, so the token never appears in the merged transcript.
      expect(occurrences(first.output, FIXTURE_TOKEN)).toBe(0);
      expect(first.output.includes("Sentry auth token (input hidden): \n")).toBe(true);

      // Re-run with the token in the environment: no token prompt, no duplicate.
      const configBefore = fixture.snapshot();
      const second = await fixture.runInTerminal(
        ["worker", "connect", "sentry"],
        sentryAnswers(sentry),
        { env: { SENTRY_AUTH_TOKEN: FIXTURE_TOKEN } },
      );
      expect(second.exitCode, redact(second.output)).toBe(0);
      expect(second.output).toContain("Using SENTRY_AUTH_TOKEN from the existing environment.");
      expect(second.output).not.toContain("Sentry auth token (input hidden)");
      expect(second.output).toContain(
        `Sentry monitor "${monitors[0]!.id}" is already configured; no duplicate added.`,
      );
      expect(occurrences(second.output, FIXTURE_TOKEN)).toBe(0);
      expect(fixture.errorMonitors()).toHaveLength(1);
      expect(fixture.snapshot()).toEqual(configBefore);
      expect(sentry.listRequests).toHaveLength(2);
      expect(sentry.unexpectedRequests).toEqual([]);

      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  120_000,
);

ptyTest(
  "worker connect sentry splits projects, stores the token for a monitor without one, and doctor warns until then",
  async () => {
    const fixture = new ConnectFixture();
    try {
      const [repo] = await fixture.bootstrap();
      const sentry = fixture.sentry({
        expectedToken: FIXTURE_TOKEN,
        otherProjects: ["web", "billing"],
      });
      const monitor = (id: string, project: string) =>
        `\n[[error_monitors]]\nid = "${id}"\nprovider = "sentry"\nrepo = "${repo!.repoName}"\n` +
        `organization = "${ORG}"\nproject = "${project}"\nbase_url = "${sentry.url}"\n` +
        `env_file = "env/${id}.env"\n`;
      writeFileSync(
        fixture.configPath,
        readFileSync(fixture.configPath, "utf8") +
          monitor("bare", PROJECT) +
          monitor("done", "billing"),
      );
      const envFile = (id: string) => join(fixture.workspaceDir, "env", `${id}.env`);
      mkdirSync(join(fixture.workspaceDir, "env"), { recursive: true });
      writeFileSync(envFile("bare"), "OTHER=1\n");
      writeFileSync(envFile("done"), `SENTRY_AUTH_TOKEN=${BAD_TOKEN}\n`);

      const doctorRows = async () => {
        const doctor = await fixture.run(
          ["worker", "doctor", "--offline", "--json"],
          fixture.root,
          { SENTRY_AUTH_TOKEN: FIXTURE_TOKEN },
        );
        expect(occurrences(doctor.stdout + doctor.stderr, FIXTURE_TOKEN)).toBe(0);
        const { checks } = JSON.parse(doctor.stdout) as {
          checks: Array<{ name: string; status: string; message: string; hint?: string }>;
        };
        return {
          exitCode: doctor.exitCode,
          rows: checks.filter((check) => check.name === "sentry-credentials"),
        };
      };
      const unsaved = await doctorRows();
      expect(unsaved.rows.map(({ status }) => status)).toEqual(["pass", "warn", "pass"]);
      expect(unsaved.rows[1]).toMatchObject({
        message: expect.stringContaining("monitor bare: SENTRY_AUTH_TOKEN is set only in"),
        hint: expect.stringContaining("devintern worker connect sentry --yes"),
      });

      const before = fixture.snapshot();
      const refused = await fixture.runInTerminal(
        ["worker", "connect", "sentry", "--token"],
        sentryAnswers(sentry, FIXTURE_TOKEN, `${PROJECT},web,missing`),
      );
      expect(refused.exitCode, redact(refused.output)).toBe(1);
      expect(refused.output).toContain(`Sentry setup skipped: ${ORG}/missing: `);
      expect(refused.output).toContain("No monitor or credential file was written.");
      expect(fixture.snapshot()).toEqual(before);
      expect(readFileSync(envFile("bare"), "utf8")).toBe("OTHER=1\n");

      const result = await fixture.runInTerminal(
        ["worker", "connect", "sentry", "--token"],
        sentryAnswers(sentry, FIXTURE_TOKEN, `${PROJECT}, web,billing`),
      );
      expect(result.exitCode, redact(result.output)).toBe(0);
      expect(occurrences(result.output, FIXTURE_TOKEN)).toBe(0);
      expect(occurrences(result.output, BAD_TOKEN)).toBe(0);
      expect(result.output).toContain(`Stored its token in ${envFile("bare")} (mode 0600).`);
      expect(result.output).toContain('Added [[error_monitors]] "sentry-web"');
      expect(result.output).toContain('Sentry monitor "done" is already configured');
      expect(fixture.errorMonitors().map(({ id }) => id)).toEqual(["bare", "done", "sentry-web"]);
      const stored = `SENTRY_AUTH_TOKEN=${FIXTURE_TOKEN}\n`;
      expect(readFileSync(envFile("bare"), "utf8") === `OTHER=1\n${stored}`).toBe(true);
      expect(statSync(envFile("bare")).mode & 0o777).toBe(0o600);
      expect(readFileSync(envFile("sentry-web"), "utf8") === stored).toBe(true);
      expect(readFileSync(envFile("done"), "utf8")).toBe(`SENTRY_AUTH_TOKEN=${BAD_TOKEN}\n`);

      const saved = await doctorRows();
      expect(saved.rows.map(({ status }) => status)).toEqual(["pass", "pass", "pass"]);
      // The warning did not change the exit code.
      expect(saved.exitCode).toBe(unsaved.exitCode);
      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  120_000,
);

ptyTest(
  "worker connect sentry fails closed when Sentry rejects the token",
  async () => {
    const fixture = new ConnectFixture();
    try {
      await fixture.bootstrap();
      const sentry = fixture.sentry({ expectedToken: FIXTURE_TOKEN });
      const before = fixture.snapshot();

      const result = await fixture.runInTerminal(
        ["worker", "connect", "sentry", "--token"],
        sentryAnswers(sentry, BAD_TOKEN),
      );

      expect(result.exitCode, redact(result.output)).toBe(1);
      expect(result.output).toContain("Sentry rejected the auth token (HTTP 401)");
      expect(result.output).toContain("No monitor or credential file was written.");
      expect(result.output).not.toContain("Sentry access works");
      expect(sentry.rejectedAuthCount).toBe(1);
      expect(sentry.unexpectedRequests).toEqual([]);
      expect(fixture.snapshot()).toEqual(before);
      expect(fixture.errorMonitors()).toEqual([]);
      // The prompt hides the typed token and the failure message must not repeat it.
      expect(occurrences(result.output, BAD_TOKEN)).toBe(0);
      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  120_000,
);

ptyTest(
  "worker connect sentry rejects an unknown --repo before prompting or writing",
  async () => {
    const fixture = new ConnectFixture();
    try {
      await fixture.bootstrap(["acme-app", "acme-api"]);
      const sentry = fixture.sentry();
      const before = fixture.snapshot();

      const result = await fixture.runInTerminal(
        ["worker", "connect", "sentry", "--repo", "acme-missing"],
        [],
      );

      expect(result.exitCode, result.output).toBe(1);
      expect(result.output).toContain('workspace repository "acme-missing" does not exist');
      expect(result.output).not.toContain("Sentry URL");
      expect(fixture.snapshot()).toEqual(before);
      expect(sentry.listRequests).toEqual([]);
      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  120_000,
);

ptyTest(
  "worker connect sentry attributes the monitor to the repo matching cwd's origin",
  async () => {
    const fixture = new ConnectFixture();
    try {
      const [, api] = await fixture.bootstrap(["acme-app", "acme-api"]);
      const sentry = fixture.sentry({ expectedToken: FIXTURE_TOKEN });

      const result = await fixture.runInTerminal(
        ["worker", "connect", "sentry"],
        sentryAnswers(sentry),
        { cwd: api!.repoDir, env: { SENTRY_AUTH_TOKEN: FIXTURE_TOKEN } },
      );

      expect(result.exitCode, redact(result.output)).toBe(0);
      // No repository prompt: cwd's origin resolved the ambiguity.
      expect(result.output).not.toContain("Repository for this Sentry project");
      const monitors = fixture.errorMonitors();
      expect(monitors).toHaveLength(1);
      expect(monitors[0]).toMatchObject({ repo: api!.repoName, project: PROJECT });
      expect(sentry.receivedBearer(FIXTURE_TOKEN)).toBe(true);
      expect(fixture.recorder.requests).toEqual([]);
    } finally {
      await fixture.release();
    }
  },
  120_000,
);
