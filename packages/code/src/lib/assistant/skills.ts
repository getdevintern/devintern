/**
 * The DevIntern agent skills the dashboard assistant follows
 * (`devintern-workspace` with its references, `devintern-delegate`,
 * `devintern-report`).
 *
 * The published package ships them in `dist/skills/` (copied from
 * `plugins/devintern/skills` by `build.ts`); a source run reads the plugin in
 * the monorepo. Each chat gets its own copy under `.claude/skills/` in its
 * directory: Claude Code discovers project skills there natively, and the
 * preamble lists the same paths for harnesses that do not.
 */

import { cpSync, existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

/** Skills the assistant is given, in the order the preamble lists them. */
export const ASSISTANT_SKILLS = [
  "devintern-workspace",
  "devintern-delegate",
  "devintern-report",
] as const;

/** Skills a page chat (about a run, PR or automation) is given. */
export const PAGE_CHAT_SKILLS = ["devintern-workspace", "devintern-delegate"] as const;

/** One skill copied into a chat directory. */
export interface InstalledSkill {
  name: string;
  description: string;
  /** Absolute path of its `SKILL.md` in the chat directory. */
  path: string;
}

/**
 * Directory holding the bundled skills: `dist/skills` in the published
 * bundle, `plugins/devintern/skills` from `src/lib/assistant/` in the monorepo.
 */
export function defaultSkillsDir(metaUrl: string = import.meta.url): string {
  const moduleDir = dirname(fileURLToPath(metaUrl));
  const isBundle = moduleDir.endsWith("/dist") || moduleDir.endsWith("\\dist");
  return isBundle
    ? join(moduleDir, "skills")
    : join(moduleDir, "..", "..", "..", "..", "..", "plugins", "devintern", "skills");
}

/** The `description:` of a SKILL.md frontmatter, or "". */
export function skillDescription(markdown: string): string {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1] ?? "";
  const line = frontmatter.split(/\r?\n/).find((entry) => entry.startsWith("description:"));
  return line ? line.slice("description:".length).trim() : "";
}

/**
 * Copy the assistant's skills into `<chatDir>/.claude/skills/`, refreshing
 * them on every first turn of a session so an upgrade reaches old chats.
 * Skills missing from the install are skipped.
 *
 * @param chatDir - The chat's working directory
 * @param skillsDir - Bundled skills (defaults to {@link defaultSkillsDir})
 * @param names - Skills to copy (default: the workspace assistant's)
 */
export function installAssistantSkills(
  chatDir: string,
  skillsDir: string = defaultSkillsDir(),
  names: readonly string[] = ASSISTANT_SKILLS,
): InstalledSkill[] {
  const installed: InstalledSkill[] = [];
  for (const name of names) {
    const source = join(skillsDir, name);
    if (!existsSync(join(source, "SKILL.md"))) continue;
    const target = join(chatDir, ".claude", "skills", name);
    try {
      cpSync(source, target, { recursive: true, force: true });
      const path = join(target, "SKILL.md");
      installed.push({ name, description: skillDescription(readFileSync(path, "utf8")), path });
    } catch {
      // A chat without one skill still works; the preamble only lists what exists.
    }
  }
  return installed;
}
