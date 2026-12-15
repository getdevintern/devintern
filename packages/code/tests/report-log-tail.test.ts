import { describe, expect, test } from "bun:test";

import { collapseRepeats, runWindow, selectLogUnits } from "../src/lib/report/log-tail";

const at = (iso: string, message: string): string => `${iso}.000Z ${message}`;

/** Collapse, then select with a generous budget unless overridden. */
function render(lines: string[], maxLines = 1000, window?: ReturnType<typeof runWindow>) {
  return selectLogUnits([collapseRepeats(lines)], { maxLines, maxBytes: 64 * 1024, window })[0]!;
}

describe("collapsing repeated log blocks", () => {
  test("keeps one copy of a repeated startup block with a count and time range", () => {
    const block = Array.from({ length: 9 }, (_, index) => `startup step ${index}`);
    const lines = Array.from({ length: 13 }, (_, run) =>
      block.map((message) => at(`2026-12-06T${String(8 + run).padStart(2, "0")}:32:00`, message)),
    ).flat();

    const output = render(["before", ...lines, "after"]).text.split("\n");

    expect(output).toEqual([
      "before",
      ...lines.slice(0, 9),
      "… previous 9 lines repeated 12× (2026-12-06T08:32 – 2026-12-06T20:32)",
      "after",
    ]);
  });

  test("collapses a repeated single line and omits the range without timestamps", () => {
    expect(render(["a", "retrying", "retrying", "retrying", "b"]).text).toBe(
      "a\nretrying\n… previous line repeated 2×\nb",
    );
  });

  test("leaves a single duplicate and non-consecutive repeats alone", () => {
    const lines = ["x", "x", "y", "x", "z", "x"];
    expect(render(lines).text).toBe(lines.join("\n"));
  });
});

describe("log line budget", () => {
  const lines = Array.from({ length: 60 }, (_, minute) =>
    at(`2026-12-06T10:${String(minute).padStart(2, "0")}:00`, `event ${minute}`),
  );
  const window = runWindow(Date.parse("2026-12-06T10:10:00Z"), Date.parse("2026-12-06T10:12:00Z"));

  test("takes the run window (with margin) first, then the newest lines, in order", () => {
    const selected = render(lines, 10, window);
    const events = selected.text.split("\n").map((line) => line.split(" ").at(-1));

    // 10:08–10:14 is the window plus its two-minute margin.
    expect(events).toEqual(["8", "9", "10", "11", "12", "13", "14", "57", "58", "59"]);
    expect(selected.dropped).toBe(true);
  });

  test("keeps the newest lines without a run", () => {
    expect(render(lines, 2).text).toBe(lines.slice(-2).join("\n"));
  });

  test("keeps untimed continuation lines with the run they follow", () => {
    const trace = [lines[10]!, "    at failingStep (engine.ts:1)", ...lines.slice(30)];
    expect(render(trace, 3, window).text).toContain("at failingStep");
  });

  test("shares the line budget across streams and respects the byte cap", () => {
    const [out, err] = selectLogUnits(
      [collapseRepeats(["a", "b"], [0, 2]), collapseRepeats(["c", "d"], [1, 3])],
      { maxLines: 2, maxBytes: 1024 },
    );
    expect([out!.text, err!.text]).toEqual(["b", "d"]);

    const [capped] = selectLogUnits([collapseRepeats(["x".repeat(100), "short"])], {
      maxLines: 10,
      maxBytes: 50,
    });
    expect(capped!.text).toBe("short");
  });
});
