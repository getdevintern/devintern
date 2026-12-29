/**
 * `devintern worker report`: what was delivered in one repository and period,
 * as Markdown for a client or manager. Not `devintern report`, which files a
 * bug report.
 *
 * Reads the registry read-only, so it works while the worker is stopped. Unlike
 * the commands in `dashboard-read-cli.ts` it asks the code host for titles.
 */

import { existsSync, writeFileSync } from "fs";
import { resolve } from "path";
import { parseArgs } from "util";

import { hostRepository, repoHostEnv } from "../advisor/host-repository";
import type { Env } from "../advisor/host-repository";
import { reportCommandFailure } from "../cli/command-failure";
import type { CommandFailure } from "../cli/command-failure";
import { writeStderr, writeStdout } from "../cli/stdio";
import { readChangeTexts } from "../code-host/change-texts";
import type { ChangeTexts } from "../code-host/change-texts";
import type { CodeHostRepository } from "../code-host/provider";
import type { RepositoryPrs } from "../state/agent-pr-stats";
import { WorkerState } from "../state/worker-state";
import { repoSteps } from "../workspace/add-target";
import { loadWorkspaceConfig } from "../workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import { resolveWorkspaceDir, workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import { probeDatabase } from "./database-probe";
import { resolveSelectedWorkspace } from "./dashboard-read-cli";
import type { WorkerReadIo } from "./dashboard-read-cli";
import { buildWorkerReport } from "./report-document";
import { dayFormatter, resolveReportPeriod } from "./report-period";
import type { ReportPeriod } from "./report-period";
import { renderWorkerReport } from "./report-render";

const HELP = `Usage: devintern worker report [--repo <name>] [--month YYYY-MM | --since <date> [--until <date>]] [options]

Print what DevIntern delivered in one repository as a Markdown document for a
client or manager: pull requests merged, waiting for review, and closed without
merging. Error fixes and scheduled maintenance are listed apart from requested
work. Titles come from the code host. Read-only; nothing is sent anywhere.
To report a problem with DevIntern itself, use \`devintern report\`.

Options:
  --repo <name>       [[repos]] name; required with more than one repository
  --month YYYY-MM     One calendar month
  --since <date>      First day, YYYY-MM-DD (default: the last 30 days)
  --until <date>      Last day, included (default: today)
  --tz <zone>         IANA timezone of the days (default: this host's zone)
  --output <file>     Write to a file instead of stdout
  --force             Let --output overwrite an existing file
  --offline           Do not ask the code host for titles
  --json              Print the data as JSON
  --workspace <path>  Use this workspace.toml or workspace directory (default:
                      ~/.devintern, or DEVINTERN_WORKSPACE_DIR)
  -h, --help          Display this help message
`;

function parseReportArgs(args: string[]) {
  return parseArgs({
    args,
    options: {
      repo: { type: "string" },
      month: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      tz: { type: "string" },
      output: { type: "string" },
      force: { type: "boolean" },
      offline: { type: "boolean" },
      json: { type: "boolean" },
      workspace: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  }).values;
}

/** Ends the command with a failure, wherever it is found. */
class ReportFailure extends Error {
  constructor(readonly failure: CommandFailure) {
    super(failure.message);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usageFailure(message: string): ReportFailure {
  return new ReportFailure({
    code: "invalid_arguments",
    message,
    hints: ["   Run `devintern worker report --help` for usage."],
    subject: { command: "worker report" },
  });
}

function loadConfig(workspaceDir: string): WorkspaceConfig {
  try {
    return loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch (error) {
    throw new ReportFailure({ code: "workspace_invalid", message: messageOf(error) });
  }
}

function selectRepo(
  { repos }: WorkspaceConfig,
  requested: string | undefined,
  args: readonly string[],
): RepoConfig {
  const names = repos.map((repo) => repo.name);
  const [first] = repos;
  if (!first) {
    throw new ReportFailure({
      code: "workspace_invalid",
      message: "The workspace has no [[repos]] to report on.",
    });
  }
  const found =
    requested === undefined
      ? repos.length === 1 && first
      : repos.find((repo) => repo.name === requested);
  if (found) return found;
  throw new ReportFailure({
    code: requested === undefined ? "invalid_arguments" : "unknown_repo",
    message:
      requested === undefined
        ? "--repo is required because this workspace has multiple repos."
        : `Unknown repo "${requested}".`,
    hints: [`   Valid repos: ${names.join(", ")}`],
    nextSteps: repoSteps(args, names, requested, "devintern worker report"),
  });
}

/** The project on the code host, and the environment with its credentials. */
interface ReportTarget {
  repository: CodeHostRepository;
  env: Env;
  /** Why `env` lacks the repository's own credentials. */
  envProblem?: string;
}

function resolveTarget(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
): ReportTarget {
  let env: Env = process.env;
  let envProblem: string | undefined;
  try {
    env = repoHostEnv(config, repo, workspaceDir);
  } catch (error) {
    envProblem = `The repository's credentials could not be read: ${messageOf(error)}`;
  }
  const repository = repo.remote ? hostRepository(repo.remote, env) : null;
  if (repository) return { repository, env, ...(envProblem ? { envProblem } : {}) };
  throw new ReportFailure({
    code: "workspace_invalid",
    message: repo.remote
      ? `The remote of "${repo.name}" is not on a code host this workspace is set up for, so its pull requests cannot be found.`
      : `"${repo.name}" has no remote, so its pull requests cannot be found.`,
    hints: envProblem ? [`   ${envProblem}`] : [],
  });
}

function readPrs(
  workspaceDir: string,
  repository: CodeHostRepository,
  period: ReportPeriod,
): RepositoryPrs {
  const dbPath = workspaceDbPath(workspaceDir);
  const probe = probeDatabase(dbPath);
  const unavailable = (message: string) =>
    new ReportFailure({ code: "database_unavailable", message });
  if (probe.kind !== "ok") throw unavailable(probe.message);
  const dayOf = dayFormatter(period.timezone);
  try {
    const state = new WorkerState(dbPath, { readonly: true });
    try {
      return state.listRepositoryPrs(repository, (time) => {
        const day = dayOf(time);
        return day >= period.since && day <= period.until;
      });
    } finally {
      state.close();
    }
  } catch (error) {
    throw unavailable(`Cannot read the pull requests in ${dbPath}: ${messageOf(error)}`);
  }
}

function overwriteFailure(output: string): ReportFailure {
  return usageFailure(`${output} already exists; pass --force to overwrite it`);
}

function writeReport(output: string, text: string, force: boolean): void {
  try {
    writeFileSync(resolve(output), text, { flag: force ? "w" : "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw overwriteFailure(output);
    throw new ReportFailure({
      code: "write_failed",
      message: `Could not write ${output}: ${messageOf(error)}`,
      nextSteps: [],
    });
  }
}

/** Host titles for the rows the report will have. */
async function lookUpTexts(
  { repository, env, envProblem }: ReportTarget,
  prs: RepositoryPrs,
  period: ReportPeriod,
  offline: boolean,
): Promise<ChangeTexts> {
  if (offline) return { texts: new Map(), problems: ["--offline was given."] };
  if (envProblem) return { texts: new Map(), problems: [envProblem] };
  const listed = [...prs.merged, ...prs.closed, ...(period.ended ? [] : prs.open)];
  return readChangeTexts(
    repository,
    env,
    listed.map((pr) => pr.changeNumber),
  );
}

async function createReport(
  args: readonly string[],
  values: ReturnType<typeof parseReportArgs>,
  workspaceDir: string,
  io: WorkerReadIo,
): Promise<void> {
  const resolved = resolveReportPeriod(values, Date.now());
  if (!resolved.ok) throw usageFailure(resolved.error);
  const { period } = resolved;
  const { output, force = false } = values;
  if (output === "") throw usageFailure("--output needs a file name");
  // Before the lookup, which can take a while; the write checks again.
  if (output && !force && existsSync(resolve(output))) throw overwriteFailure(output);

  const config = loadConfig(workspaceDir);
  const repo = selectRepo(config, values.repo, args);
  const target = resolveTarget(config, repo, workspaceDir);
  const prs = readPrs(workspaceDir, target.repository, period);
  const { texts, problems } = await lookUpTexts(target, prs, period, values.offline ?? false);
  const report = buildWorkerReport({ name: repo.name, period, prs, texts, ...target });
  const text = values.json ? `${JSON.stringify(report)}\n` : renderWorkerReport(report);

  if (output) {
    writeReport(output, text, force);
    io.stderr(`✅ Wrote ${output}\n`);
  } else {
    io.stdout(text);
  }
  const { missingTitles } = report;
  if (missingTitles > 0) {
    const reason = problems.join(" ") || "The code host returned no usable title.";
    io.stderr(
      `⚠️  ${missingTitles} ${missingTitles === 1 ? "title is" : "titles are"} missing: ${reason.replace(/\s+/g, " ")}\n`,
    );
  }
  if (prs.unknown > 0) {
    io.stderr(
      `⚠️  ${prs.unknown} closed pull request${prs.unknown === 1 ? " is" : "s are"} left out: whether or when they merged was not recorded.\n`,
    );
  }
}

/**
 * Run `devintern worker report`.
 *
 * @param args - Arguments after `report`
 * @param io - Output sinks
 * @returns Process exit code (0 success, 1 error)
 */
export async function runWorkerReport(
  args: string[],
  io: WorkerReadIo = { stdout: writeStdout, stderr: writeStderr },
): Promise<number> {
  let workspaceDir = resolveWorkspaceDir();
  try {
    let values: ReturnType<typeof parseReportArgs>;
    try {
      values = parseReportArgs(args);
    } catch (error) {
      throw usageFailure(messageOf(error));
    }
    if (values.help) {
      io.stdout(HELP);
      return 0;
    }
    const workspace = resolveSelectedWorkspace(values.workspace);
    if (!workspace.ok) {
      const [message = workspace.error, ...hints] = workspace.error.split("\n");
      throw new ReportFailure({ code: "no_workspace", message, hints });
    }
    workspaceDir = workspace.dir;
    await createReport(args, values, workspaceDir, io);
    return 0;
  } catch (error) {
    const failure: CommandFailure =
      error instanceof ReportFailure
        ? error.failure
        : { code: "unexpected_error", message: messageOf(error) };
    return reportCommandFailure(
      failure,
      {
        json: args.includes("--json"),
        log: (message) => io.stdout(`${message}\n`),
        error: (message) => io.stderr(`${message}\n`),
      },
      { workspaceDir, configPath: workspaceConfigPath(workspaceDir) },
    );
  }
}
