/**
 * The result record must survive a child whose `close` fires before its fd-3
 * data arrives, and a pipe that never ends must not hang the run.
 */

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "events";

import { parseAutoMergeResultLine } from "../src/lib/acquirers/auto-merge-cli";
import { onChildClose } from "../src/lib/worker/result-stream";

const RECORD = `${JSON.stringify({ outcome: "deferred", message: "from child" })}\n`;

function watch(graceMs?: number) {
  const child = new EventEmitter();
  const stream = new EventEmitter();
  let output = "";
  stream.on("data", (chunk: string) => {
    output += chunk;
  });
  const settled: string[] = [];
  const done = new Promise<void>((resolve) => {
    onChildClose(
      child,
      stream,
      () => () => {
        settled.push(output);
        resolve();
      },
      graceMs,
    );
  });
  return { child, stream, settled, done };
}

describe("onChildClose", () => {
  test.each(["end", "close", "error"])(
    "uses data that arrives after close, once the stream reports %s",
    (event) => {
      const { child, stream, settled } = watch();
      child.emit("close", 0, null);
      expect(settled).toHaveLength(0);
      stream.emit("data", RECORD);
      stream.emit(event, new Error("pipe"));
      expect(settled.map(parseAutoMergeResultLine)).toMatchObject([{ message: "from child" }]);
    },
  );

  test("continues at once when the stream ended before close", () => {
    const { child, stream, settled } = watch();
    stream.emit("data", RECORD);
    stream.emit("end");
    stream.emit("close");
    expect(settled).toHaveLength(0);
    child.emit("close", 0, null);
    expect(settled).toEqual([RECORD]);
  });

  test("a stream that never ends settles once, with what was received", async () => {
    const { child, stream, settled, done } = watch(10);
    stream.emit("data", RECORD);
    child.emit("close", 0, null);
    await done;
    stream.emit("end");
    stream.emit("close");
    expect(settled).toEqual([RECORD]);
  });
});
