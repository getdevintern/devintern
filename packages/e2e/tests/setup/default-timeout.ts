/**
 * Test preload (see bunfig.toml): raise Bun's 5-second default for tests and
 * hooks that set no timeout of their own, which a busy host can exceed while
 * running the built CLI. Explicit timeouts still win.
 *
 * Reaches every file of a `--parallel` run and a single-file run. A serial run
 * of several files applies it to the first file only (Bun 1.4.4).
 */
import { setDefaultTimeout } from "bun:test";

setDefaultTimeout(30_000);
