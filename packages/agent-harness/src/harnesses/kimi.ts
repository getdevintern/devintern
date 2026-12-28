/**
 * Kimi CLI harness.
 *
 * Two different CLIs install a `kimi` command, told apart by whether
 * `kimi --help` lists `--print`:
 *
 * - Legacy `kimi-cli` (Python):
 *   `kimi --print [--yolo] [--model <model>] --prompt <prompt>`
 * - Kimi Code:
 *   `kimi [--model <model>] --prompt <prompt>`. It has no `--print`, and it
 *   rejects `--yolo` with `--prompt` because prompt mode already runs with
 *   automatic approval.
 *
 * When the help text cannot be read the harness assumes the legacy CLI.
 *
 * @see https://moonshotai.github.io/kimi-cli/
 * @see https://moonshotai.github.io/kimi-code/en/reference/kimi-command
 */

import { effectiveSkipPermissions, assertModeSupported } from "../modes.js";
import { runCliProbe, summarizeFailure, warnProbeFallback } from "../probe.js";
import type { AgentHarness, AgentRunOptions, HarnessProbe, HarnessProbeOptions } from "../types.js";

export class KimiHarness implements AgentHarness {
  readonly name = "kimi";
  readonly displayName = "Kimi CLI";
  readonly defaultPath = "kimi";
  readonly promptFlag = "--prompt";
  /** No native plan/read-only enforcement documented for headless Kimi runs. */
  readonly supportedModes = [] as const;
  /**
   * Both CLIs accept `--output-format stream-json` (JSONL messages), their
   * only structured format.
   */
  readonly supportsStructuredOutput = true;

  /**
   * Detect which Kimi CLI is installed from `kimi --help`.
   *
   * Version numbers do not separate the two CLIs, so the probe checks for the
   * flag itself.
   *
   * @param executablePath - Resolved Kimi executable path/command.
   * @param options - Optional environment for the `--help` process.
   * @returns Whether `--print` exists, or `{}` when the help cannot be read.
   */
  probe(executablePath: string, options: HarnessProbeOptions = {}): HarnessProbe {
    const { stdout, stderr, failure } = runCliProbe(executablePath, ["--help"], options);
    const help = `${stdout}\n${stderr}`;
    // Both CLIs list --prompt; without it this is not their help text.
    if (failure !== undefined || !help.includes("--prompt")) {
      const text = summarizeFailure(help);
      const reason = failure ?? (text ? `unrecognized help output: ${text}` : "empty output");
      warnProbeFallback(
        `⚠️  Could not read the help of ${executablePath} (${reason}); assuming legacy kimi-cli flags`,
      );
      return {};
    }
    return { printFlag: /--print(?![\w-])/.test(help) };
  }

  /**
   * Build flags for non-interactive execution.
   *
   * @param options - Supports `skipPermissions` (`--yolo`, legacy CLI only),
   *   `model`, and `structuredOutput`.
   * @param probe - `printFlag: false` selects Kimi Code; otherwise legacy.
   * @returns Flags; prompt is supplied via {@link promptFlag}.
   */
  buildArgs(options: AgentRunOptions, probe?: HarnessProbe): string[] {
    assertModeSupported(this, options.mode);
    const args: string[] = [];

    if (probe?.printFlag !== false) {
      args.push("--print");
      if (effectiveSkipPermissions(options)) {
        args.push("--yolo");
      }
    }

    if (options.model) {
      args.push("--model", options.model);
    }

    if (options.structuredOutput) {
      args.push("--output-format", "stream-json");
    }

    // Kimi CLI does not currently support --max-turns.
    // If it adds support in the future, uncomment the following:
    // if (options.maxTurns !== undefined) {
    //   args.push("--max-turns", String(options.maxTurns));
    // }

    return args;
  }
}
