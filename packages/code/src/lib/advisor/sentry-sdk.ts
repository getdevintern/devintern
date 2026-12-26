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

/** Whether git ignores `path`; false when that cannot be told either. */
function surelyIgnored(files: CheckoutFiles, path: string): boolean {
  try {
    return files.ignored(path);
  } catch {
    return false;
  }
}

/** Whether the manifest at `path` lists an SDK; undefined when it is there but cannot be judged. */
function listsSdk(
  files: CheckoutFiles,
  path: string,
  lists: (text: string) => boolean,
): boolean | undefined {
  try {
    const text = files.read(path);
    return text !== undefined && lists(text) && !files.ignored(path);
  } catch {
    return surelyIgnored(files, path) ? false : undefined;
  }
}

/**
 * The names of the packages in `parent`; undefined when they cannot be told. A
 * symlink may be one; it is not followed, so its manifests cannot be judged.
 */
function packagesIn(files: CheckoutFiles, parent: string): string[] | undefined {
  try {
    return files
      .list(parent)
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .filter((entry) => !files.ignored(`${parent}/${entry.name}`))
      .map((entry) => entry.name);
  } catch {
    return surelyIgnored(files, parent) ? [] : undefined;
  }
}

/**
 * Where a Sentry SDK is listed: `package.json`, or `a package.json under apps/`.
 * Null for nowhere; undefined when none was found and something could not be read.
 */
export function sentrySdkManifest(files: CheckoutFiles): string | null | undefined {
  let unknown = false;
  const manifestIn = (dir: string): string | undefined =>
    MANIFESTS.find(([name, lists]) => {
      const listed = listsSdk(files, `${dir}${name}`, lists);
      if (listed === undefined) unknown = true;
      return listed;
    })?.[0];

  try {
    files.list("");
  } catch {
    // Not a readable directory: that a manifest is absent there means nothing.
    return undefined;
  }
  const root = manifestIn("");
  if (root) return root;
  for (const parent of PACKAGE_DIRS) {
    const packages = packagesIn(files, parent);
    if (!packages || packages.length > MAX_PACKAGES) unknown = true;
    for (const name of packages?.slice(0, MAX_PACKAGES) ?? []) {
      const manifest = manifestIn(`${parent}/${name}/`);
      if (manifest) return `a ${manifest} under ${parent}/`;
    }
  }
  return unknown ? undefined : null;
}
