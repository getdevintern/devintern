// Dead-code ratchet. knip (configured in knip.json) reports unused files,
// exports, types, and dependencies across the monorepo. Findings that predate
// this check live in knip-baseline.json; anything new fails lint, and an entry
// that is no longer reported must be dropped from the baseline so the list only
// shrinks. Run `bun run lint:knip --update` after removing dead code.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASELINE_PATH = join(import.meta.dir, "..", "knip-baseline.json");
const ISSUE_TYPES = [
  "files",
  "dependencies",
  "devDependencies",
  "optionalPeerDependencies",
  "unlisted",
  "binaries",
  "unresolved",
  "exports",
  "types",
  "nsExports",
  "nsTypes",
  "enumMembers",
  "namespaceMembers",
  "duplicates",
  "catalog",
] as const;

type KnipIssue = { file: string } & Partial<Record<string, unknown>>;

function issueName(entry: unknown): string {
  if (Array.isArray(entry)) return entry.map(issueName).join("|");
  if (entry && typeof entry === "object" && "name" in entry) return String(entry.name);
  return String(entry);
}

function collectFindings(issues: KnipIssue[]): string[] {
  const findings = new Set<string>();
  for (const issue of issues) {
    for (const type of ISSUE_TYPES) {
      const value = issue[type];
      if (type === "files" && value === true) findings.add(`files ${issue.file}`);
      if (Array.isArray(value)) {
        for (const entry of value) findings.add(`${type} ${issue.file} ${issueName(entry)}`);
      } else if (value && typeof value === "object") {
        for (const name of Object.keys(value)) findings.add(`${type} ${issue.file} ${name}`);
      }
    }
  }
  return [...findings].sort();
}

const run = Bun.spawnSync(
  ["bun", "x", "knip", "--no-progress", "--no-exit-code", "--reporter", "json"],
  {
    cwd: join(import.meta.dir, ".."),
    stderr: "inherit",
  },
);
if (run.exitCode !== 0) {
  console.error("knip failed to run");
  process.exit(run.exitCode ?? 1);
}
const report = JSON.parse(run.stdout.toString()) as { issues: KnipIssue[] };
const current = collectFindings(report.issues);

if (process.argv.includes("--update")) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`knip baseline updated: ${current.length} known findings`);
  process.exit(0);
}

const baseline = new Set<string>(JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as string[]);
const currentSet = new Set(current);
const added = current.filter((finding) => !baseline.has(finding));
const fixed = [...baseline].filter((finding) => !currentSet.has(finding));

if (added.length > 0) {
  console.error(
    `knip found new unused code or dependencies. Remove them, or if knip is wrong, teach knip.json about the entry point:\n${added.map((f) => `  ${f}`).join("\n")}`,
  );
}
if (fixed.length > 0) {
  console.error(
    `These knip-baseline.json entries are no longer reported. Run \`bun run lint:knip --update\` to shrink the baseline:\n${fixed.map((f) => `  ${f}`).join("\n")}`,
  );
}
if (added.length > 0 || fixed.length > 0) process.exit(1);
