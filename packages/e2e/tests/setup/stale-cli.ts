/**
 * Test preload (see bunfig.toml): stop before any test runs against a built CLI
 * that predates its sources. See helpers/stale-cli.ts.
 */
import { resolve } from "node:path";
import { staleCliMessage } from "../../helpers/stale-cli";

const message = staleCliMessage(resolve(import.meta.dir, "../../../.."));
if (message) throw new Error(message);
