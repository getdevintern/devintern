/**
 * Test preload (see bunfig.toml): give tests and hooks in tests/local that set no
 * timeout of their own 30 seconds instead of Bun's 5, which a busy host can
 * exceed while running the built CLI. Explicit per-test and per-hook timeouts
 * still win.
 *
 * The call is added to each local test file as it loads. A setDefaultTimeout()
 * in this preload would override `--timeout` in the other suites' runners, and
 * would reach only the first file of a serial run (Bun 1.4.4).
 */
import { plugin } from "bun";

const inject =
  'import { setDefaultTimeout as setLocalTimeout } from "bun:test"; setLocalTimeout(30_000); ';

plugin({
  name: "local-default-timeout",
  setup(build) {
    build.onLoad({ filter: /[\\/]e2e[\\/]tests[\\/]local[\\/].*\.test\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      // Stays on the first line so reported line numbers do not move; a shebang
      // has to be dropped because it is only valid at the very start.
      return { loader: "ts", contents: inject + source.replace(/^#!.*/, "") };
    });
  },
});
