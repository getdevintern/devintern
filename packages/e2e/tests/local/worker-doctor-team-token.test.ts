/**
 * Offline e2e: `worker doctor` and the worker's own clone/fetch agree on a
 * team's `env_file` token for a private HTTPS GitHub repository.
 *
 * A wrapper `git` on PATH refuses every network subcommand unless
 * `GITHUB_TOKEN` carries the team token, and logs which token each command
 * saw. Git's URL rewrite sends the GitHub remote to the fixture's local bare
 * repository, so the real git operations stay offline; GitHub's API is a
 * loopback fake. Doctor first checks the repository with `git ls-remote`, then
 * the daemon clones and fetches it at startup; both must present the team
 * token.
 */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const GITHUB_PRELOAD = resolve(import.meta.dir, "../../helpers/github-api-redirect-preload.cjs");
const builtCli = existsSync(cliPath);

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function installTokenCheckingGit(fixture: WorkerFixture, expectedToken: string): { log: string } {
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git must be on the test runner PATH");
  const dir = join(fixture.root, "git-token-probe");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "network.log");
  writeFileSync(log, "");
  const wrapper = join(dir, "git");
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      "sub=",
      "skip=0",
      'for arg in "$@"; do',
      '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
      '  case "$arg" in',
      "    -C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env) skip=1 ;;",
      "    -*) ;;",
      '    *) sub="$arg"; break ;;',
      "  esac",
      "done",
      'case "$sub" in',
      "  clone|fetch|pull|push|ls-remote)",
      '    token="${GITHUB_TOKEN:-missing}"',
      `    printf '%s %s\\n' "$sub" "$token" >> ${shQuote(log)}`,
      `    if [ "$token" != ${shQuote(expectedToken)} ]; then`,
      "      echo \"fatal: could not read Username for 'https://github.com': terminal prompts disabled\" >&2",
      "      exit 128",
      "    fi",
      "    ;;",
      "esac",
      `exec ${shQuote(realGit)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  chmodSync(wrapper, 0o700);
  fixture.env.PATH = `${dir}${delimiter}${fixture.env.PATH}`;
  return { log };
}

test.skipIf(!builtCli)(
  "worker doctor and an ad-hoc/automation run use a team env_file token for a private GitHub remote",
  async () => {
    const github = new FakeGitHubIssues([]);
    const fixture = new WorkerFixture({ rootPrefix: "devintern-e2e-doctor-team-token-" });
    try {
      await fixture.prepare();
      const tasksDir = join(fixture.root, "tasks");
      mkdirSync(tasksDir, { recursive: true });
      writeFileSync(
        join(tasksDir, "ready.md"),
        "---\nkey: ready\nstatus: todo\ntype: Feature\n---\n\n# Ready task\n",
      );
      fixture.env.MARKDOWN_TASKS_DIR = tasksDir;
      fixture.env.BUN_OPTIONS = `--preload ${GITHUB_PRELOAD}`;
      fixture.env.E2E_GITHUB_API_URL = github.url;

      const remote = `https://github.com/${github.slug}.git`;
      const gitConfig = join(fixture.root, "gitconfig");
      writeFileSync(gitConfig, `[url "file://${fixture.remote}"]\n\tinsteadOf = ${remote}\n`);
      fixture.env.GIT_CONFIG_GLOBAL = gitConfig;
      const { log } = installTokenCheckingGit(fixture, github.token);

      writeFileSync(
        join(fixture.workspaceDir, "workspace.toml"),
        [
          "[workspace]",
          "dashboard = false",
          "",
          "[defaults]",
          'tracker = "markdown"',
          'worker_task_args = "--create-pr --skip-clarity-check --skip-comments"',
          "",
          "[[teams]]",
          'name = "platform"',
          'tracker = "markdown"',
          'task_query = "status=todo"',
          'env_file = "platform.env"',
          'repo = "fixture"',
          "",
          "[[repos]]",
          'name = "fixture"',
          `remote = "${remote}"`,
          'default_branch = "e2e-base"',
          "",
        ].join("\n"),
      );
      writeFileSync(join(fixture.workspaceDir, "platform.env"), `GITHUB_TOKEN=${github.token}\n`, {
        mode: 0o600,
      });
      writeFileSync(join(fixture.workspaceDir, ".env"), `MARKDOWN_TASKS_DIR=${tasksDir}\n`, {
        mode: 0o600,
      });

      // Doctor checks the repository with the team's token.
      const doctor = await fixture.runCli(["worker", "doctor", "--json"]);
      expect(doctor.exitCode, doctor.stdout + doctor.stderr).toBe(0);
      expect(doctor.stdout).toContain("Repository access");
      expect(readFileSync(log, "utf8")).toContain(`ls-remote ${github.token}`);

      // The worker's startup clone and fetch use the same token.
      fixture.start();
      await fixture.waitForReady(30_000);
      const network = readFileSync(log, "utf8").trim().split("\n");
      expect(network).toContain(`clone ${github.token}`);
      expect(network).toContain(`fetch ${github.token}`);
    } finally {
      await fixture.dispose();
      github.stop();
    }
  },
  120_000,
);
