/**
 * Whether a repository's manifests list a Sentry SDK. Manifests are untrusted:
 * they are parsed, never run, and the evidence names only fixed file and folder names.
 */

import { z } from "zod";

import { parseToml } from "../workspace/toml";
import type { CheckoutFiles } from "./checkout-files";

/** Folders whose direct subfolders are a monorepo's packages. */
const PACKAGE_DIRS = ["apps", "packages", "services"];
const MAX_PACKAGES = 100;

/** `@sentry/*` packages that upload builds or are a part of an SDK, not an SDK themselves. */
const NOT_AN_SDK = /^@sentry\/(cli(-.*)?|.*plugin.*|core|types|utils|wizard)$/;

const names = z.record(z.string(), z.unknown()).catch({});
const requirements = z.array(z.unknown()).catch([]);
const requirementGroups = z.record(z.string(), requirements).catch({});

const PackageJson = z.object({ dependencies: names, devDependencies: names });
const ComposerJson = z.object({ require: names });
const CargoToml = z.object({
  dependencies: names,
  workspace: z.object({ dependencies: names }).catch({ dependencies: {} }),
});
const PyprojectToml = z.object({
  project: z
    .object({ dependencies: requirements, "optional-dependencies": requirementGroups })
    .catch({ dependencies: [], "optional-dependencies": {} }),
  "dependency-groups": requirementGroups,
  tool: z
    .object({ poetry: z.object({ dependencies: names }) })
    .catch({ poetry: { dependencies: {} } }),
});

/** A Python requirement on the SDK: `sentry-sdk[django]>=2`. */
const PYTHON_SDK = /^\s*sentry[-_]sdk(?![\w.-])/i;

function inPackageJson(text: string): boolean {
  const { dependencies, devDependencies } = PackageJson.parse(JSON.parse(text));
  return Object.keys({ ...dependencies, ...devDependencies }).some(
    (name) => name === "sentry-expo" || (name.startsWith("@sentry/") && !NOT_AN_SDK.test(name)),
  );
}

function inPyproject(text: string): boolean {
  const manifest = PyprojectToml.parse(parseToml(text));
  return [
    ...manifest.project.dependencies,
    ...Object.values(manifest.project["optional-dependencies"]).flat(),
    ...Object.values(manifest["dependency-groups"]).flat(),
    ...Object.keys(manifest.tool.poetry.dependencies),
  ].some((requirement) => typeof requirement === "string" && PYTHON_SDK.test(requirement));
}

function inCargo(text: string): boolean {
  const { dependencies, workspace } = CargoToml.parse(parseToml(text));
  return "sentry" in dependencies || "sentry" in workspace.dependencies;
}

const MANIFESTS: readonly (readonly [string, (text: string) => boolean])[] = [
  ["package.json", inPackageJson],
  ["pyproject.toml", inPyproject],
  ["requirements.txt", (text) => text.split("\n").some((line) => PYTHON_SDK.test(line))],
  ["Gemfile", (text) => /^\s*gem\s*\(?\s*["']sentry-(?!cli)[a-z_]+["']/m.test(text)],
  [
    "go.mod",
    (text) =>
      /^\s*(?:require\s+)?github\.com\/getsentry\/sentry-go(?:\/\S+)?\s+v(?!.*\/\/ indirect)/m.test(
        text,
      ),
  ],
  ["Cargo.toml", inCargo],
  [
    "composer.json",
    (text) =>
      Object.keys(ComposerJson.parse(JSON.parse(text)).require).some((name) =>
        /^sentry\/(sentry|sentry-laravel|sentry-symfony)$/.test(name),
      ),
  ],
];

/** The first manifest in `dir` that lists an SDK; one that cannot be read lists none. */
function manifestIn(files: CheckoutFiles, dir: string): string | undefined {
  return MANIFESTS.find(([name, lists]) => {
    const path = `${dir}${name}`;
    try {
      const text = files.read(path);
      return text !== undefined && !files.ignored(path) && lists(text);
    } catch {
      return false;
    }
  })?.[0];
}

/** Where a Sentry SDK is listed: `package.json`, or `a package.json under apps/`; null for nowhere. */
export function sentrySdkManifest(files: CheckoutFiles): string | null {
  const root = manifestIn(files, "");
  if (root) return root;
  for (const parent of PACKAGE_DIRS) {
    let packages: string[];
    try {
      packages = files
        .list(parent)
        .filter((entry) => entry.isDirectory() && !files.ignored(`${parent}/${entry.name}`))
        .slice(0, MAX_PACKAGES)
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const name of packages) {
      const manifest = manifestIn(files, `${parent}/${name}/`);
      if (manifest) return `a ${manifest} under ${parent}/`;
    }
  }
  return null;
}
