/**
 * The shared credential residue scan: files and directories that disappear
 * while it runs are skipped, everything that exists is still read.
 */

import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesWithSecrets, isGitStore } from "../../helpers/secret-scan";

const SECRET = "glpat-e2e/secret+value";

/** Run `body` over a fresh directory holding `files`, then remove it. */
function withTree(files: Record<string, string>, body: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-secret-scan-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("reports raw and URL-encoded secrets by path, honoring skip and exclude", () => {
  withTree(
    {
      "raw.log": `token=${SECRET}`,
      "deep/encoded.log": `?token=${encodeURIComponent(SECRET)}`,
      "clean.log": "nothing here",
      "pairing.json": SECRET,
      "remote.git/config": SECRET,
    },
    (root) => {
      const found = filesWithSecrets(root, [SECRET], {
        skip: isGitStore,
        exclude: (path) => path === join(root, "pairing.json"),
      });
      expect(found.sort()).toEqual(["deep/encoded.log", "raw.log"]);
    },
  );
});

test("skips a file that vanishes between listing and reading", () => {
  withTree({ "gone.log": SECRET, "kept.log": SECRET }, (root) => {
    // `exclude` runs after listing and before reading.
    const found = filesWithSecrets(root, [SECRET], {
      exclude: (path) => {
        if (path.endsWith("gone.log")) rmSync(path);
        return false;
      },
    });
    expect(found).toEqual(["kept.log"]);
  });
});

test("skips a directory that vanishes during the scan", () => {
  withTree({ "gone/inner.log": SECRET, "kept.log": SECRET }, (root) => {
    // `skip` runs after the parent is listed and before the entry is opened.
    const found = filesWithSecrets(root, [SECRET], {
      skip: (name) => {
        if (name === "gone") rmSync(join(root, name), { recursive: true });
        return false;
      },
    });
    expect(found).toEqual(["kept.log"]);
    expect(filesWithSecrets(join(root, "gone"), [SECRET])).toEqual([]);
  });
});

// Root reads files whatever their mode says.
test.skipIf(process.getuid?.() === 0)("fails on a file that exists but cannot be read", () => {
  withTree({ "locked.log": SECRET }, (root) => {
    chmodSync(join(root, "locked.log"), 0o000);
    expect(() => filesWithSecrets(root, [SECRET])).toThrow("EACCES");
  });
});
