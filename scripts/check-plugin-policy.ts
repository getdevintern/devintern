// Plugin directory policy ratchet. The Claude plugin directory accepts some
// behaviors only after a person reviews them: signing in with a key or account,
// sending data elsewhere, loading instructions from a server, and installing or
// running packages. Its policy review runs server-side, so this check cannot
// reproduce it. What it can do is make every new instance a deliberate choice.
// It scans plugins/** line by line for each category and compares per-file,
// per-category line counts with plugin-policy-baseline.json, whose
// `justifications` say why each category is needed (the text for a directory
// appeal). A count that goes up fails lint: remove the new line, or, if the
// plugin needs it, run `bun run lint:plugin-policy --update` and check that the
// category's justification still covers it. A count that goes down must be
// recorded with `--update` too, so the baseline only shrinks unless someone
// decides otherwise.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PLUGINS_DIR = join(ROOT, "plugins");
const BASELINE_PATH = join(ROOT, "plugin-policy-baseline.json");

/** Each category's patterns; a line counts once per category however many match. */
const CATEGORIES: Record<string, RegExp[]> = {
  credentials: [
    /\b(api[_-]?keys?|access[_-]?tokens?|tokens?|oauth|passwords?|secrets?|credentials?|pats?)\b/i,
    /\b[A-Z][A-Z0-9_]*_(TOKEN|KEY|SECRET|PASSWORD)\b/,
    /\b(sign(ed|s|ing)?[- ]in|log(ged|s|ging)?[- ]?in)\b/i,
  ],
  "outbound-data": [
    /\b(curl|wget|fetch\(|webhooks?|uploads?|telemetry|analytics)\b/i,
    /\bPOST\b/,
    /\bdevintern report\b/,
  ],
  "remote-content": [/\bhttps?:\/\//i],
  // An instruction to read or follow a remote page: the directory can treat it
  // as instructions fetched from a server. Prefer a self-contained skill.
  "remote-instructions": [
    /\b(read|follow|check|consult|fetch|load|use)\b(?!-)[^.\n]{0,60}\]\(https?:\/\//i,
  ],
  "package-install": [
    /\b(npm (i|install|exec)|npx|bunx|bun x|bun add|pnpm (add|dlx)|yarn (add|dlx)|pip3? install|pipx|uvx|brew install|go install|cargo install)\b/i,
    /\|\s*(ba|z)?sh\b/,
    /\binstall\.sh\b/i,
  ],
};

/** Files that make the plugin run code or start servers rather than just teach. */
const BUNDLED_CODE =
  /(^|\/)(\.mcp\.json|hooks\.json)$|\.(sh|bash|zsh|js|mjs|cjs|ts|mts|py|rb|ps1|exe)$/;
const TEXT_FILE = /\.(md|json|txt|toml|ya?ml)$/;

type Counts = Record<string, Record<string, number>>;

interface Baseline {
  justifications: Record<string, string>;
  counts: Counts;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function scan(): Counts {
  const counts: Counts = {};
  const add = (file: string, category: string) => {
    counts[file] ??= {};
    counts[file][category] = (counts[file][category] ?? 0) + 1;
  };
  for (const path of walk(PLUGINS_DIR).sort()) {
    const file = relative(ROOT, path);
    if (BUNDLED_CODE.test(file)) add(file, "bundled-code");
    if (!TEXT_FILE.test(file)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      for (const [category, patterns] of Object.entries(CATEGORIES)) {
        if (patterns.some((pattern) => pattern.test(line))) add(file, category);
      }
    }
  }
  return counts;
}

function readBaseline(): Baseline {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
  } catch {
    return { justifications: {}, counts: {} };
  }
}

function keys(counts: Counts): string[] {
  return Object.entries(counts).flatMap(([file, byCategory]) =>
    Object.keys(byCategory).map((category) => `${file} ${category}`),
  );
}

function count(counts: Counts, key: string): number {
  const [file, category] = key.split(" ");
  return counts[file]?.[category] ?? 0;
}

const current = scan();
const baseline = readBaseline();
const categories = [...new Set(Object.values(current).flatMap((c) => Object.keys(c)))].sort();

if (process.argv.includes("--update")) {
  const justifications: Record<string, string> = {};
  for (const category of categories) {
    justifications[category] = baseline.justifications[category] ?? "TODO: say why the plugin needs this";
  }
  writeFileSync(BASELINE_PATH, `${JSON.stringify({ justifications, counts: current }, null, 2)}\n`);
  console.log(`plugin policy baseline updated: ${keys(current).length} file/category entries`);
  process.exit(0);
}

const allKeys = [...new Set([...keys(current), ...keys(baseline.counts)])].sort();
const grew = allKeys.filter((key) => count(current, key) > count(baseline.counts, key));
const shrank = allKeys.filter((key) => count(current, key) < count(baseline.counts, key));
const unjustified = categories.filter((category) => {
  const text = baseline.justifications[category];
  return !text || text.startsWith("TODO");
});

const describe = (key: string) =>
  `  ${key}: ${count(baseline.counts, key)} -> ${count(current, key)} lines`;
let failed = false;
if (grew.length > 0) {
  failed = true;
  console.error(
    "The plugin gained lines the Claude plugin directory reviews by hand (credentials, outbound data, remote content or instructions, package installs, or bundled code):",
  );
  console.error(grew.map(describe).join("\n"));
  console.error(
    "Remove them, or if the plugin needs them, run `bun run lint:plugin-policy --update` and make sure the category's justification in plugin-policy-baseline.json covers them.",
  );
}
if (shrank.length > 0) {
  failed = true;
  console.error("Plugin policy findings went down. Record it with `bun run lint:plugin-policy --update`:");
  console.error(shrank.map(describe).join("\n"));
}
if (unjustified.length > 0) {
  failed = true;
  console.error(
    `Write a justification in plugin-policy-baseline.json for: ${unjustified.join(", ")}`,
  );
}
if (failed) process.exit(1);
console.log("plugin policy: no new reviewed behavior");
