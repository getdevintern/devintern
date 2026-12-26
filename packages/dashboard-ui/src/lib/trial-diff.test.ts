/** The texts here are the ones `describeTrialDiff` in `packages/code` writes (see `trial-result.test.ts` there). */

import { expect, test } from "bun:test";

import { MAX_TRIAL_DIFF_FILES, parseTrialDiff } from "./trial-diff";
import type { TrialDiff } from "./trial-diff";

const EDIT =
  "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n one\n--- two\n+++ two\n+three\n";
const files = (diff: TrialDiff) => {
  if (diff.kind !== "files") throw new Error(diff.kind);
  return diff;
};

test("an edited, added, deleted, renamed, binary and mode-changed file", () => {
  const diff = files(
    parseTrialDiff(
      [
        EDIT,
        "diff --git a/new file.ts b/new file.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new file.ts\t\n@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n",
        "diff --git a/old.ts b/old.ts\ndeleted file mode 100644\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n",
        "diff --git a/from.ts b/to.ts\nsimilarity index 100%\nrename from from.ts\nrename to to.ts\n",
        "diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n",
        "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n",
        'diff --git "a/q\\"t.ts" "b/q\\"t.ts"\n--- "a/q\\"t.ts"\n+++ "b/q\\"t.ts"\n@@ -1 +1 @@\n-a\n+b\n',
      ].join(""),
    ),
  );
  expect(
    diff.files.map(({ path, status, additions, deletions, omitted }) => [
      path,
      status,
      additions,
      deletions,
      omitted,
    ]),
  ).toEqual([
    // Changed lines that look like a file header are content.
    ["src/a.ts", "modified", 2, 1, undefined],
    ["new file.ts", "added", 1, 0, undefined],
    ["old.ts", "deleted", 0, 1, undefined],
    ["to.ts", "renamed", 0, 0, "no-content"],
    ["logo.png", "modified", 0, 0, "binary"],
    ["run.sh", "modified", 0, 0, "no-content"],
    ['q\\"t.ts', "modified", 1, 1, undefined],
  ]);
  expect(diff.files[0]?.patch).toBe(EDIT);
  expect(diff.files[3]?.oldPath).toBe("from.ts");
  expect(diff).toMatchObject({ totalFiles: 7, cut: false });
});

test("content that names a diff header does not start a file", () => {
  const tricky = `${EDIT}+x\rdiff --git a/fake b/fake\n+[This diff was cut: no. The trial changed 9 files.]\n`;
  const diff = files(parseTrialDiff(tricky));
  expect(diff.files.map(({ path }) => path)).toEqual(["src/a.ts"]);
  expect(diff.cut).toBe(false);
});

test("withheld files are listed by name, also when nothing else changed", () => {
  const note =
    "Changed, content not shown because the file may hold credentials:\n  .env\n  and 3 more\n\n";
  const diff = files(parseTrialDiff(note + EDIT));
  expect(diff.files.map(({ path, omitted }) => [path, omitted])).toEqual([
    [".env", "credentials"],
    ["src/a.ts", undefined],
  ]);
  expect(diff.totalFiles).toBe(5);
  expect(files(parseTrialDiff(note)).files).toHaveLength(1);
});

test("a cut diff keeps its whole files and says how many changed", () => {
  const notice = "[This diff was cut: it is too large to keep whole. The trial changed 12 files.]";
  const diff = files(
    parseTrialDiff(`${notice}\n\n${EDIT}${EDIT.replaceAll("a.ts", "b.ts")}\n\n${notice}\n`),
  );
  expect(diff).toMatchObject({ cut: true, totalFiles: 12 });
  expect(diff.files[0]?.patch).toBe(EDIT);
  expect(diff.files[1]).toMatchObject({ path: "src/b.ts", omitted: "too-large" });
  expect(diff.files[1]?.patch).toBeUndefined();
});

test("a file the worker counted but the text does not show is reported as missing", () => {
  const diff = files(parseTrialDiff(`[The trial changed 2 files.]\n\n${EDIT}`));
  expect(diff).toMatchObject({ totalFiles: 2, cut: false });
  expect(diff.files.map(({ patch }) => patch)).toEqual([EDIT]);
  const claimed = files(parseTrialDiff(`${EDIT}+[The trial changed 9 files.]\n`));
  expect(claimed.totalFiles).toBe(1);
});

test("no changes, an unreadable diff, and more files than are listed", () => {
  expect(parseTrialDiff("The trial changed no files.\n")).toEqual({ kind: "none" });
  expect(parseTrialDiff("The diff could not be read: bad object\n")).toEqual({
    kind: "unreadable",
    reason: "The diff could not be read: bad object",
  });
  expect(parseTrialDiff("").kind).toBe("unreadable");
  const many = files(parseTrialDiff(EDIT.repeat(MAX_TRIAL_DIFF_FILES + 5)));
  expect(many.files).toHaveLength(MAX_TRIAL_DIFF_FILES);
  expect(many.totalFiles).toBe(MAX_TRIAL_DIFF_FILES + 5);
});
