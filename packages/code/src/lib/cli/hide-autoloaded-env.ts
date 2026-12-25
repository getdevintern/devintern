/**
 * Side-effect module: `src/index.ts` imports it first, so modules that copy
 * `process.env` while loading (the sandbox resolver's trusted snapshot) never
 * see values Bun took from the project's `.env` files.
 */

import { hideAutoloadedEnv } from "./autoloaded-env";

hideAutoloadedEnv();
