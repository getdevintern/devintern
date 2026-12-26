/**
 * The comment above an `[[automations]]` entry that was installed from a pack.
 * It is the record of which pack an automation came from and when it was
 * added, whoever installed it: the dashboard, the CLI and setup all go through
 * `installCatalogPack`.
 */

import type { CatalogPack } from "./catalog";

/** Starts the comment; the quoted pack id follows. */
const INSTALLED_PACK_COMMENT = "# Installed from automation pack ";

/** Pack id, then what versions before the date existed did not write. */
const COMMENT_FIELDS =
  /^"([^"]+)"(?: \(version \d+\)\. Added (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\.)?/;

/** Where an automation came from, by its comment. */
export interface PackInstall {
  packId: string;
  /** Epoch ms; absent for an entry installed before the comment had a date. */
  addedAt?: number;
}

/** The comment line for a pack installed at `now` (epoch ms). */
export function packInstallComment(
  pack: Pick<CatalogPack, "id" | "version" | "description">,
  now: number,
): string {
  const added = new Date(now).toISOString().replace(/\.\d+Z$/, "Z");
  return `${INSTALLED_PACK_COMMENT}"${pack.id}" (version ${pack.version}). Added ${added}. ${pack.description}`;
}

function parseComment(line: string): PackInstall | undefined {
  const [, packId, added] = COMMENT_FIELDS.exec(line.slice(INSTALLED_PACK_COMMENT.length)) ?? [];
  if (!packId) return undefined;
  const addedAt = added ? Date.parse(added) : NaN;
  return { packId, ...(Number.isNaN(addedAt) ? {} : { addedAt }) };
}

/**
 * What the comment directly above each `[[automations]]` entry says, by the
 * entry's automation id. The TOML parser drops comments, so this reads the
 * text; a comment it cannot place is left out.
 */
export function packInstallsFromComments(toml: string): Map<string, PackInstall> {
  const installs = new Map<string, PackInstall>();
  let install: PackInstall | undefined;
  let inEntry = false;
  for (const raw of toml.split("\n")) {
    const line = raw.trim();
    if (line.startsWith(INSTALLED_PACK_COMMENT)) {
      install = parseComment(line);
      inEntry = false;
    } else if (install === undefined || line === "" || line.startsWith("#")) {
      continue;
    } else if (!inEntry) {
      inEntry = /^\[\[\s*automations\s*\]\]/.test(line);
      if (!inEntry) install = undefined;
    } else {
      const id = /^id\s*=\s*["']([^"']+)["']/.exec(line)?.[1];
      if (id) installs.set(id, install);
      if (id || line.startsWith("[")) install = undefined;
    }
  }
  return installs;
}
