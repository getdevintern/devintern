/** Evidence a pipeline plugin registers in artifact-publication tests. */

import { crc32, deflateSync } from "node:zlib";

/**
 * Copies the test's evidence files into the run output and registers them.
 *
 * Step options: `from` (directory holding `report.txt` and `screenshot.png`)
 * and, off by default, `recordEnv` (variable names whose values the step writes
 * to `<from>/seen-env.json`, to show what the task process inherited).
 */
export const EVIDENCE_PLUGIN = `import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default {
  name: "evidence",
  create(config: { from: string; recordEnv?: string[] }) {
    return {
      name: "evidence",
      async run(context: any) {
        mkdirSync(context.outputDir, { recursive: true });
        for (const [key, file, title, kind, mediaType] of [
          ["report", "report.txt", "Test report", "report", "text/plain"],
          ["screenshot", "screenshot.png", "Greeting screenshot", "image", "image/png"],
        ]) {
          const path = join(context.outputDir, file);
          copyFileSync(join(config.from, file), path);
          await context.artifacts.addFile({ key, path, title, kind, mediaType });
        }
        if (config.recordEnv) {
          const seen = Object.fromEntries(config.recordEnv.map((name) => [name, process.env[name]]));
          writeFileSync(join(config.from, "seen-env.json"), JSON.stringify(seen));
        }
        return { kind: "continue" };
      },
    };
  },
};
`;

/** A valid 1x1 PNG of a random colour, so each run uploads different bytes. */
export function randomPng(): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const typed = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(crc32(typed), 4);
    return Buffer.concat([frame.subarray(0, 4), typed, frame.subarray(4)]);
  };
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const pixel = Buffer.from([0, ...crypto.getRandomValues(new Uint8Array(3))]);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(pixel)),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

/** The `worker runs artifacts <id> --json` fields this suite reads. */
export interface RunArtifactsJson {
  artifacts: Array<{
    key: string;
    available: boolean;
    publication?: { status: string; commentId?: number };
    upload?: { status: string; url?: string; message?: string };
  }>;
}
