/**
 * Install a bundled automation pack into a workspace.
 *
 * `devintern automations add <pack>` writes the pack prompt to
 * `prompts/<id>.md` in the workspace home and appends one `[[automations]]`
 * entry pointing at it with `prompt_file`, so `workspace.toml` stays short and
 * the user edits the prompt as a Markdown file afterwards.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";

import { parseWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { workerWorkspaceView } from "../workspace/manual-only";
import { workspaceConfigPath } from "../workspace/paths";
import type { CatalogPack, CatalogSchedule } from "./catalog";
import type { AutomationConfig } from "./config";
import {
  AUTOMATION_PROMPTS_DIR,
  loadAutomationPrompt,
  resolveAutomationPromptPath,
} from "./prompt";

/** Starts the comment above an installed entry; the quoted pack id follows. */
export const INSTALLED_PACK_COMMENT = "# Installed from automation pack ";

export interface InstallCatalogPackOptions {
  workspaceDir: string;
  /**
   * Explicit path to the workspace config file. Defaults to
   * `<workspaceDir>/workspace.toml`. `devintern automations add --workspace`
   * accepts a full file path (matching `worker add`/`worker`), so callers that
   * resolve one pass it here instead of relying on the fixed file name.
   */
  configPath?: string;
  pack: CatalogPack;
  /**
   * Required when the workspace has more than one worker repo (`manual_only`
   * repos are not targets).
   */
  repo?: string;
  /** Override the installed automation id (defaults to the pack id). */
  id?: string;
  /** Override the pack's schedule. */
  schedule?: CatalogSchedule;
  /** Install disabled (`enabled = false`) so the schedule stays off. */
  disabled?: boolean;
}

export interface InstallCatalogPackResult {
  id: string;
  configPath: string;
  /** false when an identical automation was already installed. */
  added: boolean;
  repo?: string;
  /** Absolute path of the prompt file written for a new install. */
  promptPath?: string;
}

/** Escape a string as a single-line TOML basic string (handles newlines). */
export function tomlBasicString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

/** A pack's prompt as installed. */
export function packPromptText(pack: CatalogPack): string {
  return pack.prompt.replace(/\r\n/g, "\n").trimEnd();
}

/** Whether an installed entry's prompt (inline or file) matches the pack's. */
export function installedPromptMatches(
  existing: AutomationConfig,
  prompt: string,
  workspaceDir: string,
): boolean {
  const loaded = loadAutomationPrompt(existing, workspaceDir);
  return loaded.ok && loaded.text.replace(/\r\n/g, "\n").trimEnd() === prompt;
}

/**
 * Write the pack prompt to `prompts/<id>.md`. An existing file is kept when it
 * already holds this prompt and refused otherwise, so a hand-written prompt is
 * never overwritten.
 *
 * @returns Whether the file was created
 */
function writePromptFile(path: string, prompt: string): boolean {
  if (existsSync(path)) {
    if (readFileSync(path, "utf8").replace(/\r\n/g, "\n").trimEnd() === prompt) return false;
    throw new Error(
      `Prompt file ${path} already exists with different content. ` +
        `Choose another id with --id, or move the file away first.`,
    );
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${prompt}\n`);
  return true;
}

/** Write the config; when that fails, take back a prompt file created for it. */
function writeInstall(
  config: { path: string; text: string },
  prompt: { path: string; text: string },
): void {
  const created = writePromptFile(prompt.path, prompt.text);
  try {
    writeFileSync(config.path, config.text);
  } catch (error) {
    if (created) unlinkSync(prompt.path);
    throw error;
  }
}

/**
 * The id to install a pack under: its own, or one naming the repository
 * (`docs-drift-web-app`) when an automation or a prompt file has that already.
 */
export function freePackAutomationId(
  packId: string,
  repo: string,
  taken: ReadonlySet<string>,
  workspaceDir: string,
): string {
  const isFree = (id: string) =>
    !taken.has(id) && !existsSync(join(workspaceDir, AUTOMATION_PROMPTS_DIR, `${id}.md`));
  let id = packId;
  for (let n = 1; !isFree(id); n++) id = `${packId}-${repo}${n === 1 ? "" : `-${n}`}`;
  return id;
}

function schedulesEqual(a: CatalogPack["schedule"], b: CatalogPack["schedule"]): boolean {
  return (a.cron ?? "") === (b.cron ?? "") && (a.interval ?? "") === (b.interval ?? "");
}

/**
 * The repo a pack runs in: the requested one, or the only choice there is.
 *
 * @returns The `[[repos]]` name to pin, or undefined when none needs naming
 * @throws When the pack needs a `repo` in a workspace with several worker
 *         repos, `repo` is unknown or `manual_only`, or every configured repo
 *         is `manual_only`
 */
export function resolvePackRepo(
  config: WorkspaceConfig,
  requested: string | undefined,
  configPath = "workspace.toml",
): string | undefined {
  // The worker never runs automations on manual_only repos (validation
  // rejects them), so only worker repos are targets, like `worker add`.
  const workerRepos = workerWorkspaceView(config).repos.map((entry) => entry.name);
  const manualRepos = config.repos.filter((entry) => entry.manualOnly).map((entry) => entry.name);
  if (manualRepos.length > 0 && workerRepos.length === 0) {
    throw new Error(
      `No repos configured for the worker in ${configPath} (manual_only repos are skipped). ` +
        "Run `devintern worker add-repo` inside a checkout first.",
    );
  }
  if (requested) {
    if (manualRepos.includes(requested)) {
      throw new Error(
        `Repo "${requested}" is manual_only; the worker does not run automations there. ` +
          `Worker repos: ${workerRepos.join(", ")}.`,
      );
    }
    if (!workerRepos.includes(requested)) {
      throw new Error(
        `Repo "${requested}" does not match any [[repos]] name (${workerRepos.join(", ") || "none"}).`,
      );
    }
    return requested;
  }
  if (workerRepos.length > 1) {
    throw new Error(
      `This workspace has multiple repositories; pass --repo <name> (${workerRepos.join(", ")}).`,
    );
  }
  // Pin the single worker repo so the entry cannot be read as aimed at a
  // manual-only checkout.
  return manualRepos.length > 0 ? workerRepos[0] : undefined;
}

/**
 * Install one catalog pack into `workspace.toml`.
 *
 * @throws When the id is taken by a different automation, the pack needs a
 *         `repo` in a workspace with several worker repos, `repo` is unknown
 *         or `manual_only`, every configured repo is `manual_only`, or the
 *         resulting config is invalid.
 */
export function installCatalogPack(options: InstallCatalogPackOptions): InstallCatalogPackResult {
  const { workspaceDir, pack } = options;
  const schedule = options.schedule ?? pack.schedule;
  const configPath = options.configPath ?? workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) {
    throw new Error(`No workspace.toml at ${configPath}. Run \`devintern worker scaffold\` first.`);
  }

  const content = readFileSync(configPath, "utf8");
  const config = parseWorkspaceConfig(content, configPath);
  const id = options.id ?? pack.id;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error(
      `Invalid automation id "${id}": use letters, digits, ".", "_", or "-", starting with a letter or digit.`,
    );
  }
  const prompt = packPromptText(pack);

  const existing = config.automations.find((automation) => automation.id === id);
  if (existing) {
    // Idempotent only when every installed setting matches. A repeat install
    // that changes enabled/open_pr/allow_no_changes/repo/prompt is a conflict,
    // not a no-op: the user may have edited the entry, and it must not be
    // silently overwritten.
    const repoMatches = options.repo === undefined || existing.repo === options.repo;
    if (
      installedPromptMatches(existing, prompt, workspaceDir) &&
      schedulesEqual(existing, schedule) &&
      existing.enabled === !options.disabled &&
      (existing.openPr ?? false) === pack.openPr &&
      (existing.allowNoChanges ?? false) === pack.allowNoChanges &&
      repoMatches
    ) {
      return { id, configPath, added: false, repo: existing.repo };
    }
    throw new Error(
      `Automation id "${id}" already exists with different settings. ` +
        `Choose another id with --id, or remove the existing entry first.`,
    );
  }

  const repo = resolvePackRepo(config, options.repo, configPath);

  const lines = [
    "",
    `${INSTALLED_PACK_COMMENT}"${pack.id}" (version ${pack.version}). ${pack.description}`,
    "[[automations]]",
    `id = ${tomlBasicString(id)}`,
    `enabled = ${options.disabled ? "false" : "true"}`,
  ];
  if (schedule.cron) lines.push(`cron = ${tomlBasicString(schedule.cron)}`);
  if (schedule.interval) lines.push(`interval = ${tomlBasicString(schedule.interval)}`);
  if (repo) lines.push(`repo = ${tomlBasicString(repo)}`);
  lines.push(`open_pr = ${pack.openPr ? "true" : "false"}`);
  lines.push(`allow_no_changes = ${pack.allowNoChanges ? "true" : "false"}`);
  const promptFile = `${AUTOMATION_PROMPTS_DIR}/${id}.md`;
  lines.push(`prompt_file = ${tomlBasicString(promptFile)}`);
  lines.push("");

  const separator = content.endsWith("\n") ? "" : "\n";
  const updated = `${content}${separator}${lines.join("\n")}`;

  // Validate the whole document before persisting anything.
  parseWorkspaceConfig(updated, configPath);
  const promptPath = resolveAutomationPromptPath(promptFile, workspaceDir);
  writeInstall({ path: configPath, text: updated }, { path: promptPath, text: prompt });

  return { id, configPath, added: true, repo, promptPath };
}
