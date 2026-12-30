import { expect, test } from "bun:test";

import { MAX_TARGET_TEXT, parsePlan } from "./plan";

const plan = (...shots: unknown[]): string => JSON.stringify({ shots });

test("a valid plan keeps its fields", () => {
  const shot = {
    route: "#/prs",
    title: "Merged",
    reason: "new column",
    width: 390,
    height: 844,
    click: "Merged",
    focus: "acme/web",
  };
  expect(parsePlan(JSON.stringify({ shots: [shot], notes: "n" }), 4)).toEqual({
    shots: [shot],
    notes: "n",
    rejected: [],
  });
});

test("missing fields get defaults and sizes are clamped", () => {
  const { shots } = parsePlan(
    plan({ route: "#/stats" }, { route: "#/", title: "a\n[b]", width: 1, height: 99_999 }),
    4,
  );
  expect(shots).toEqual([
    { route: "#/stats", title: "Dashboard #/stats", reason: "", width: 1440, height: 900 },
    { route: "#/", title: "a  b", reason: "", width: 360, height: 2400 },
  ]);
});

test("a file that is not a plan throws", () => {
  for (const raw of ["", "not json", "null", "3", "{}", '{"shots":"x"}']) {
    expect(() => parsePlan(raw, 4)).toThrow();
  }
  expect(parsePlan(plan(), 4).shots).toEqual([]);
});

test("only dashboard hash routes are accepted", () => {
  const bad = ["https://evil.example", "//evil", "#runs", "#/a b", '#/"x"', "#/a#b", 7, undefined];
  const { shots, rejected } = parsePlan(
    plan(...bad.map((route) => ({ route })), { route: "#/prs/diff?repo=a%2Fb&number=1" }),
    20,
  );
  expect(shots.map((shot) => shot.route)).toEqual(["#/prs/diff?repo=a%2Fb&number=1"]);
  expect(rejected).toHaveLength(bad.length);
});

test("a bad entry does not lose the others, and maxShots caps the plan", () => {
  expect(parsePlan(plan(null, "x", { route: "#/a" }), 4)).toMatchObject({
    shots: [{ route: "#/a" }],
    rejected: ["shot 1: not an object", "shot 2: not an object"],
  });
  expect(parsePlan(plan({ route: "#/a" }, { route: "#/b" }), 1).shots).toHaveLength(1);
});

test("click and focus are trimmed text with a length limit", () => {
  const longest = "x".repeat(MAX_TARGET_TEXT);
  const { shots, rejected } = parsePlan(
    plan(
      { route: "#/a", click: "  Merged \n 12 ", focus: longest },
      { route: "#/b", click: " ", focus: null },
      { route: "#/c", click: `${longest}x` },
      { route: "#/d", focus: { selector: "body" } },
    ),
    8,
  );
  expect(shots).toHaveLength(2);
  expect(shots[0]).toMatchObject({ click: "Merged 12", focus: longest });
  expect(shots[1]).not.toHaveProperty("click");
  expect(shots[1]).not.toHaveProperty("focus");
  expect(rejected).toEqual([
    `shot 3: click is longer than ${MAX_TARGET_TEXT} characters`,
    "shot 4: focus is not text",
  ]);
});
