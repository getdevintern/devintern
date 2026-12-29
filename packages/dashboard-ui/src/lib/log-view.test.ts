import { expect, test } from "bun:test";

import type { LogEntry } from "@/lib/api";
import { emptyLogsCopy, matchesQuery } from "@/lib/log-view";

function entry(partial: Partial<LogEntry>): LogEntry {
  return {
    index: 0,
    timestamp: null,
    level: "info",
    stream: "out",
    message: "",
    taskKey: null,
    ...partial,
  };
}

test("matchesQuery is a case-insensitive substring match", () => {
  const line = entry({ message: "❌ Run PROJ-1 failed: git push rejected" });
  expect(matchesQuery(line, "PROJ-1")).toBe(true);
  expect(matchesQuery(line, "proj-1")).toBe(true);
  expect(matchesQuery(line, "rejected")).toBe(true);
  expect(matchesQuery(line, "approved")).toBe(false);
});

test("matchesQuery treats blank/whitespace queries as match-all", () => {
  const line = entry({ message: "anything" });
  expect(matchesQuery(line, "")).toBe(true);
  expect(matchesQuery(line, "   ")).toBe(true);
});

test("emptyLogsCopy names the active level filter", () => {
  expect(emptyLogsCopy("error", "").title).toBe("No errors in the recent log");
  expect(emptyLogsCopy("warn", "").title).toBe("No warnings in the recent log");
  expect(emptyLogsCopy("error", "push").title).toBe("No matching errors");
  expect(emptyLogsCopy("all", "").title).toBe("No log entries in this window");
  expect(emptyLogsCopy("all", "push").title).toBe("No matching entries");
});

test("emptyLogsCopy says when older entries were not read", () => {
  expect(emptyLogsCopy("error", "", true).body).toStartWith("Older entries were not read. ");
  expect(emptyLogsCopy("error", "").body).not.toContain("not read");
});
