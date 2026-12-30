/**
 * `devintern worker connect datadog` without a terminal: the built CLI checks
 * the token against `FakeDatadogServer` and writes the monitor, or nothing.
 * One case answers the prompts on a pseudo-terminal.
 *
 * `--site` only accepts real Datadog sites, so `helpers/datadog-redirect-preload.cjs`
 * sends `https://api.<site>` to the fake.
 */

import { expect, test } from "bun:test";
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
import { join, resolve } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { cliPath } from "../../helpers/fixture-workspace";
import { command } from "../../helpers/process";
import { PtySession, ptyAvailable } from "../../helpers/pty";
import { FakeDatadogServer } from "../../providers/fake-datadog";

const cliTest = test.skipIf(!existsSync(cliPath));
const PRELOAD = resolve(import.meta.dir, "../../helpers/datadog-redirect-preload.cjs");
const TOKEN = "ddsat_e2e_connect_fixture_7f3a9c";
const ROTATED_TOKEN = "ddsat_e2e_connect_rotated_0b41d2";

interface ConnectDocument {
  result: string;
  code?: string;
  error?: string;
  warnings?: string[];
  monitors?: Array<{ id: string; envFile: string; action: string }>;
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const fixture = new Fixture();
  try {
    await run(fixture);
    expect(fixture.datadog.unexpectedRequests).toEqual([]);
  } finally {
    await fixture.datadog.cleanup();
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

class Fixture {
  readonly root = mkdtempSync(join(tmpdir(), "devintern-e2e-connect-datadog-"));
  readonly datadog = new FakeDatadogServer({ expectedToken: TOKEN });
  readonly workspaceDir: string;
  private readonly env: Record<string, string>;

  constructor() {
    const env = isolatedEnvironment(this.root);
    this.env = {
      ...env,
      E2E_DATADOG_API_URL: this.datadog.url,
      BUN_OPTIONS: `${env.BUN_OPTIONS ?? ""} --preload=${PRELOAD}`.trim(),
    };
    this.workspaceDir = env.DEVINTERN_WORKSPACE_DIR!;
    mkdirSync(this.workspaceDir, { recursive: true });
    writeFileSync(
      join(this.workspaceDir, "workspace.toml"),
      '[defaults]\ntracker = "linear"\n\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n',
    );
  }

  /** Run `worker connect datadog --json`; neither stream may show a token. */
  async connect(
    args: string[],
    token = TOKEN,
  ): Promise<{ exitCode: number; doc: ConnectDocument }> {
    const result = await command(
      [process.execPath, cliPath, "worker", "connect", "datadog", ...args, "--json"],
      this.root,
      { ...this.env, DATADOG_ACCESS_TOKEN: token },
    );
    const output = result.stdout + result.stderr;
    expect(output.includes(token), "token in the output").toBe(false);
    return { exitCode: result.exitCode, doc: JSON.parse(result.stdout) as ConnectDocument };
  }

  /** Answer the prompts on a terminal, with the token exported in the shell. */
  async connectInTerminal(answers: Array<[prompt: string, answer: string]>) {
    const session = new PtySession([process.execPath, cliPath, "worker", "connect", "datadog"], {
      cwd: this.root,
      env: { ...this.env, DATADOG_ACCESS_TOKEN: TOKEN },
    });
    const deadline = Date.now() + 45_000;
    try {
      let seen = 0;
      for (const [prompt, answer] of answers) {
        for (;;) {
          const found = session.output.indexOf(prompt, seen);
          if (found >= 0) {
            seen = found + prompt.length;
            break;
          }
          if (session.exitCode !== null || Date.now() > deadline) {
            throw new Error(`No prompt "${prompt}":\n${session.output.replaceAll(TOKEN, "***")}`);
          }
          await Bun.sleep(20);
        }
        session.write(`${answer}\r`);
      }
      const exitCode = await session.waitForExit(deadline);
      expect(session.rawOutput.includes(TOKEN), "token in the output").toBe(false);
      return { exitCode, output: session.output };
    } finally {
      session.close();
    }
  }

  /** Everything the command may write. */
  files(): { config: string; env: string[] } {
    const envDir = join(this.workspaceDir, "env");
    return {
      config: readFileSync(join(this.workspaceDir, "workspace.toml"), "utf8"),
      env: existsSync(envDir) ? readdirSync(envDir).sort() : [],
    };
  }
}

cliTest(
  "worker connect datadog checks the service, writes one monitor and a 0600 token file, and replaces the token only with --yes",
  () =>
    withFixture(async (fixture) => {
      const args = ["--service", "e2e-service", "--site", "datadoghq.eu", "--query", "env:prod"];

      const added = await fixture.connect(args);
      expect(added.exitCode, added.doc.error).toBe(0);
      expect(added.doc).toMatchObject({
        target: "datadog",
        result: "connected",
        credential: { kind: "api-token" },
        monitors: [
          {
            id: "datadog-e2e-service",
            service: "e2e-service",
            site: "datadoghq.eu",
            repo: "app",
            action: "added",
            openIssues: 1,
          },
        ],
      });
      expect(fixture.datadog.searches).toMatchObject([
        { host: "api.datadoghq.eu", query: 'service:"e2e-service" (env:prod)', states: ["OPEN"] },
      ]);
      const tokenFile = join(fixture.workspaceDir, added.doc.monitors![0]!.envFile);
      expect(readFileSync(tokenFile, "utf8") === `DATADOG_ACCESS_TOKEN=${TOKEN}\n`).toBe(true);
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      const after = fixture.files();
      const { error_monitors: monitors } = Bun.TOML.parse(after.config) as {
        error_monitors: unknown[];
      };
      expect(monitors).toEqual([
        {
          id: "datadog-e2e-service",
          provider: "datadog",
          repo: "app",
          service: "e2e-service",
          site: "datadoghq.eu",
          query: "env:prod",
          env_file: "env/datadog-e2e-service.env",
        },
      ]);

      const again = await fixture.connect(args);
      expect(again.exitCode).toBe(1);
      expect(again.doc).toMatchObject({ result: "failure", code: "monitor_exists" });
      expect(fixture.datadog.searches).toHaveLength(1);

      writeFileSync(tokenFile, `DATADOG_ACCESS_TOKEN=${ROTATED_TOKEN}\n`);
      const replaced = await fixture.connect([...args, "--yes"]);
      expect(replaced.exitCode, replaced.doc.error).toBe(0);
      expect(replaced.doc.monitors).toMatchObject([{ action: "updated" }]);
      expect(readFileSync(tokenFile, "utf8") === `DATADOG_ACCESS_TOKEN=${TOKEN}\n`).toBe(true);
      expect(fixture.files()).toEqual(after);
    }),
  60_000,
);

cliTest(
  "worker connect datadog writes nothing for a rejected token or a missing permission",
  () =>
    withFixture(async (fixture) => {
      const before = fixture.files();

      const rejected = await fixture.connect(["--service", "e2e-service"], ROTATED_TOKEN);
      expect(rejected.exitCode).toBe(1);
      expect(rejected.doc).toMatchObject({
        result: "failure",
        code: "datadog_validation_failed",
        error: expect.stringContaining("rejected the access token (HTTP 401)"),
      });

      fixture.datadog.failWith = 403;
      const forbidden = await fixture.connect(["--service", "e2e-service"]);
      expect(forbidden.exitCode).toBe(1);
      expect(forbidden.doc).toMatchObject({
        code: "datadog_validation_failed",
        error: expect.stringContaining("no error_tracking_read permission (HTTP 403)"),
      });
      expect(fixture.files()).toEqual(before);
    }),
  60_000,
);

cliTest(
  "worker connect datadog with several services writes none when one check fails, and warns about a silent one",
  () =>
    withFixture(async (fixture) => {
      const before = fixture.files();
      const args = ["--service", "e2e-service,quiet", "--service", "broken"];
      fixture.datadog.failServices.add("broken");
      fixture.datadog.silentServices.add("quiet");

      const failed = await fixture.connect(args);
      expect(failed.exitCode).toBe(1);
      expect(failed.doc).toMatchObject({
        code: "datadog_validation_failed",
        error: expect.stringContaining('service "broken"'),
      });
      expect(fixture.datadog.searches).toHaveLength(2);
      expect(fixture.files()).toEqual(before);

      fixture.datadog.failServices.clear();
      const added = await fixture.connect(args);
      expect(added.exitCode, added.doc.error).toBe(0);
      expect(added.doc.monitors).toMatchObject([
        { service: "e2e-service", openIssues: 1 },
        { service: "quiet", openIssues: 0 },
        { service: "broken", openIssues: 1 },
      ]);
      expect(added.doc.warnings).toEqual([expect.stringContaining('service "quiet"')]);
      expect(fixture.files().env).toHaveLength(3);
    }),
  60_000,
);

cliTest.skipIf(!ptyAvailable)(
  "worker connect datadog at a terminal saves a shell-only token, splits services, and leaves configured monitors alone",
  () =>
    withFixture(async (fixture) => {
      const configPath = join(fixture.workspaceDir, "workspace.toml");
      const monitor = (id: string, service: string, rest = "") =>
        `\n[[error_monitors]]\nid = "${id}"\nprovider = "datadog"\nrepo = "app"\nservice = "${service}"\n${rest}`;
      writeFileSync(
        configPath,
        readFileSync(configPath, "utf8") +
          monitor("bare", "e2e-service") +
          monitor("inline", "billing", `env = { DATADOG_ACCESS_TOKEN = "${ROTATED_TOKEN}" }\n`),
      );
      const answers = (services: string): Array<[string, string]> => [
        ["Datadog site, number or name", ""],
        ["(separate several with commas): ", services],
        ["Datadog search filter", ""],
      ];

      const added = await fixture.connectInTerminal(answers("e2e-service, billing,web"));
      expect(added.exitCode, added.output).toBe(0);
      expect(added.output).toContain('monitor "inline" is already configured; it was left alone');
      expect(added.output).toContain(
        'edit the [[error_monitors]] entry "inline" in workspace.toml',
      );
      expect(added.output).not.toContain("--yes");
      expect(added.output).not.toContain(ROTATED_TOKEN);
      expect(added.output).toContain('monitor "bare" updated');
      expect(added.output).toContain('monitor "datadog-web" added');
      const after = fixture.files();
      expect(after.env).toEqual(["bare.env", "datadog-web.env"]);
      for (const name of after.env) {
        const path = join(fixture.workspaceDir, "env", name);
        expect(readFileSync(path, "utf8") === `DATADOG_ACCESS_TOKEN=${TOKEN}\n`).toBe(true);
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }

      const again = await fixture.connectInTerminal(answers("e2e-service"));
      expect(again.exitCode, again.output).toBe(0);
      expect(again.output).toContain('monitor "bare" is already configured');
      expect(again.output).toContain("worker connect datadog --yes");
      expect(fixture.files()).toEqual(after);
      expect(fixture.datadog.searches).toHaveLength(2);
    }),
  60_000,
);
