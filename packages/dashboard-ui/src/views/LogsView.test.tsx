/**
 * Logs empty state: when no capture file exists, the copy explains where a
 * worker writes its logs and lists the directories the dashboard searched.
 */

import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { LogSourceInfo } from "@/lib/api";
import { LogsUnavailable } from "@/views/LogsView";

function missing(path: string, stream: LogSourceInfo["stream"]): LogSourceInfo {
  return {
    path,
    stream,
    exists: false,
    totalBytes: 0,
    readBytes: 0,
    truncated: false,
    error: "",
  };
}

test("lists the searched workspace once when both capture files are missing", () => {
  const html = renderToStaticMarkup(
    createElement(LogsUnavailable, {
      sources: [
        missing("/home/u/.devintern/worker.stdout.log", "out"),
        missing("/home/u/.devintern/worker.stderr.log", "err"),
      ],
    }),
  );
  expect(html).toContain("No worker logs found");
  expect(html).toContain("in its workspace home, however it was started");
  expect(html).toContain("different workspace from the worker&#x27;s");
  expect(html).toContain("devintern worker service logs");
  expect(html).not.toContain("launchd");
  expect(html).not.toContain("terminal");
  expect(html).toContain("Looked in");
  expect(html.match(/<li[^>]*>\/home\/u\/\.devintern<\/li>/g)).toHaveLength(1);
});

test("omits the path list when no sources were searched", () => {
  const html = renderToStaticMarkup(createElement(LogsUnavailable, { sources: [] }));
  expect(html).toContain("in its workspace home, however it was started");
  expect(html).not.toContain("Looked in");
  expect(html).not.toContain("<li");
});
