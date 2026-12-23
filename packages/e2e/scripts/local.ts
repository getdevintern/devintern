/** The package `test` script: the offline suite behind the host-wide slot. */
import { resolve } from "node:path";
import { runSuite } from "../helpers/suite-slot";

process.exit(
  await runSuite({
    command: [process.execPath, "test"],
    args: process.argv.slice(2),
    cwd: resolve(import.meta.dir, ".."),
  }),
);
