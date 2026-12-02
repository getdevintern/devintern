// Size and complexity ratchet. `.oxlintrc.json` holds the hard caps every file
// must meet today; this check holds the stricter target limits below. Source
// files (tests and e2e helpers are out of scope) that predate a target live in
// lint-ratchet-baseline.json as per-file, per-rule violation counts. A file
// that gains a violation fails lint, and a count that went down must be
// recorded with `bun run lint:ratchet --update`, so the baseline only shrinks.
// Once a rule has no baseline entries left, its target can move into
// `.oxlintrc.json` as the hard cap.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const BASELINE_PATH = join(ROOT, "lint-ratchet-baseline.json");

/** Target limits. Lower one only when its baseline entries are gone. */
const TARGETS = {
  complexity: 20,
  "max-depth": 4,
  "max-params": 5,
  "max-nested-callbacks": 4,
  "max-lines": 800,
  "max-lines-per-function": 200,
  "max-statements": 60,
} as const;

const SOURCE_EXTENSIONS = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
/** Tests, test helpers, generated or vendored code, and examples are out of scope. */
const EXCLUDED =
  /(^|\/)(tests?|__tests__|e2e|dist|out|node_modules)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.d\.ts$|^packages\/e2e\/|^examples\//;

type Counts = Record<string, Record<string, number>>;

interface Diagnostic {
  code: string;
  message: string;
  filename: string;
  labels?: Array<{ span?: { line?: number } }>;
}

function sourceFiles(): string[] {
  const listed = Bun.spawnSync(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "packages", "scripts"],
    { cwd: ROOT },
  );
  if (listed.exitCode !== 0) throw new Error("git ls-files failed");
  return listed.stdout
    .toString()
    .split("\n")
    .filter((file) => SOURCE_EXTENSIONS.test(file) && !EXCLUDED.test(file));
}

function lint(files: string[]): Diagnostic[] {
  const config = {
    plugins: [],
    categories: { correctness: "off" },
    rules: Object.fromEntries(
      Object.entries(TARGETS).map(([rule, limit]) => [rule, ["error", limit]]),
    ),
  };
  const cacheDir = join(ROOT, "node_modules", ".cache");
  mkdirSync(cacheDir, { recursive: true });
  const configPath = join(cacheDir, "lint-ratchet.oxlintrc.json");
  writeFileSync(configPath, JSON.stringify(config));
  const run = Bun.spawnSync(
    ["bun", "x", "oxlint", "--disable-nested-config", "-c", configPath, "-f", "json", ...files],
    { cwd: ROOT, stderr: "inherit" },
  );
  const output = run.stdout.toString();
  if (!output.trim().startsWith("{")) {
    console.error("oxlint failed to run");
    process.exit(run.exitCode || 1);
  }
  return (JSON.parse(output) as { diagnostics: Diagnostic[] }).diagnostics;
}

function ruleOf(diagnostic: Diagnostic): string {
  return diagnostic.code.replace(/^eslint\((.*)\)$/, "$1");
}

function count(diagnostics: Diagnostic[]): Counts {
  const counts: Counts = {};
  for (const diagnostic of diagnostics) {
    const rule = ruleOf(diagnostic);
    if (!(rule in TARGETS)) continue;
    const file = (counts[diagnostic.filename] ??= {});
    file[rule] = (file[rule] ?? 0) + 1;
  }
  return sortCounts(counts);
}

function sortCounts(counts: Counts): Counts {
  return Object.fromEntries(
    Object.keys(counts)
      .sort()
      .map((file) => [
        file,
        Object.fromEntries(
          Object.keys(counts[file] ?? {})
            .sort()
            .map((rule) => [rule, counts[file]?.[rule] ?? 0]),
        ),
      ]),
  );
}

function total(counts: Counts): number {
  return Object.values(counts).reduce(
    (sum, rules) => sum + Object.values(rules).reduce((a, b) => a + b, 0),
    0,
  );
}

const diagnostics = lint(sourceFiles());
const current = count(diagnostics);

if (process.argv.includes("--update")) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
  console.log(
    `lint ratchet baseline updated: ${total(current)} known violations in ${Object.keys(current).length} files`,
  );
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Counts;
const regressions: string[] = [];
const improvements: string[] = [];
for (const file of new Set([...Object.keys(current), ...Object.keys(baseline)])) {
  for (const rule of Object.keys(TARGETS)) {
    const now = current[file]?.[rule] ?? 0;
    const known = baseline[file]?.[rule] ?? 0;
    if (now > known) {
      const details = diagnostics
        .filter((d) => d.filename === file && ruleOf(d) === rule)
        .map((d) => `      line ${d.labels?.[0]?.span?.line ?? "?"}: ${d.message}`);
      regressions.push(`  ${file} ${rule}: ${known} -> ${now}\n${details.join("\n")}`);
    } else if (now < known) {
      improvements.push(`  ${file} ${rule}: ${known} -> ${now}`);
    }
  }
}

if (regressions.length > 0) {
  console.error(
    `New size/complexity violations against the lint ratchet targets (scripts/check-lint-ratchet.ts). Split the function or module along a real seam; do not add a baseline entry:\n${regressions.join("\n")}`,
  );
}
if (improvements.length > 0) {
  console.error(
    `These lint-ratchet-baseline.json counts went down. Run \`bun run lint:ratchet --update\` to shrink the baseline:\n${improvements.join("\n")}`,
  );
}
if (regressions.length > 0 || improvements.length > 0) process.exit(1);
