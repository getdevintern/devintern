/**
 * @devintern/agent-harness
 *
 * Agent harness abstraction for running AI coding agents
 * (Claude Code, Opencode, Codex, Cursor CLI, etc.).
 *
 * Adding a new harness:
 *   1. Create `src/harnesses/<name>.ts` implementing `AgentHarness`.
 *   2. Register it in `src/registry.ts`.
 *   3. Re-export it from `src/harnesses/index.ts`.
 */

// Types
export type {
  AgentEffort,
  AgentHarness,
  AgentRunMode,
  AgentRunOptions,
  AgentRunResult,
  AgentStreamEvent,
  AgentStreamLineParser,
  AgentStreamParserSink,
  AgentStreamUsage,
  HarnessBuildContext,
  HarnessInvocation,
  HarnessProbe,
  HarnessProbeOptions,
  McpServerConfig,
  ResolvedHarness,
  StructuredOutputResult,
} from "./types.js";

// Shared errors
export { HarnessUnavailableError, ProviderBlockedError } from "./errors.js";

// Run modes (plan / readonly) and capability checks
export {
  UnsupportedAgentModeError,
  assertModeSupported,
  constrainedModeAllowsExternalTools,
  effectiveSkipPermissions,
  getSupportedModes,
  isConstrainedMode,
  isModeSupported,
  type ConstrainedAgentRunMode,
} from "./modes.js";

// Reasoning-effort validation and per-run capability warning
export {
  AGENT_EFFORTS,
  InvalidAgentEffortError,
  isAgentEffort,
  parseAgentEffort,
  warnEffortUnsupported,
} from "./effort.js";

// Registry
export {
  registerHarness,
  getHarness,
  listHarnesses,
  HARNESS_ALIASES,
  DEFAULT_HARNESS_NAME,
} from "./registry.js";

// Harness chain (comma-separated AGENT_HARNESS failover lists)
export {
  parseHarnessList,
  resolveHarnessChain,
  resolveHarnessChainSync,
  resetMiseShimWarnings,
  type HarnessChainEntry,
  type HarnessChainIssue,
  type HarnessChainOptions,
  type ResolvedHarnessChain,
} from "./harness-chain.js";
export type { HarnessChainEvaluation, HarnessEntryReadiness } from "./harness-chain.js";

// Prompt argument construction
export { buildPromptArgs } from "./prompt-args.js";
export {
  UnsafePrivateDirectoryError,
  defaultOutputDir,
  ensureOutputBaseDir,
  ensurePrivateDirectory,
  perUserTempDir,
  resolveOutputBaseDir,
} from "./private-dir.js";

// Harness capability probing (version-dependent flags, e.g. Opencode v1/v2)
export {
  buildHarnessInvocation,
  parseMajorVersion,
  parseVersion,
  probeCliVersion,
  probeHarness,
  readCliVersion,
  type CliVersionProbeResult,
  resetHarnessProbeCache,
} from "./probe.js";

// Attachment helpers (path injection + native image args)
export {
  appendAttachmentPathsToPrompt,
  attachmentKindForPath,
  isImagePath,
  preparePromptWithAttachments,
  type AttachmentKind,
  type PromptAttachment,
} from "./attachments.js";

// Resolver
export {
  resolveHarness,
  findInPath,
  getHarnessCliCommand,
  isHarnessCliAvailable,
  isHarnessInstalled,
  listInstalledHarnesses,
  resolveExecutablePath,
  resolveExecutablePathStrict,
  resolveExecutablePathWithRetry,
  type HarnessInstallOptions,
  type HarnessResolutionOptions,
  type ListInstalledHarnessesOptions,
  type ResolveWithRetryOptions,
} from "./resolver.js";

// Built-in harnesses
export { AntigravityHarness } from "./harnesses/antigravity.js";
export { ClaudeCodeHarness } from "./harnesses/claude-code.js";
export { ClineHarness } from "./harnesses/cline.js";
export { CodexHarness } from "./harnesses/codex.js";
export { CursorHarness } from "./harnesses/cursor.js";
export {
  DeepSeekHarness,
  DEEPSEEK_HEADLESS_PROFILE_PATH,
  DEEPSEEK_TESTED_VERSION,
} from "./harnesses/deepseek.js";
/** @deprecated Use {@link AntigravityHarness}. Re-exports AntigravityHarness. */
export { GeminiHarness } from "./harnesses/gemini.js";
export { GooseHarness } from "./harnesses/goose.js";
export { GrokHarness } from "./harnesses/grok.js";
export { KiloCodeHarness } from "./harnesses/kilo-code.js";
export { KimiHarness } from "./harnesses/kimi.js";
export { MUSE_MIN_VERSION, MUSE_READONLY_PROFILE, MuseHarness } from "./harnesses/muse.js";
export { OpencodeHarness } from "./harnesses/opencode.js";
export { PiHarness } from "./harnesses/pi.js";
export { QwenCodeHarness } from "./harnesses/qwen.js";
export { ReasonixHarness } from "./harnesses/reasonix.js";

// Runners
export { runAgentBun } from "./runners/bun.js";
export { runAgentNode, type NodeRunnerOptions } from "./runners/node.js";

// Process-group reaper (prevents orphaned dev servers / watchers)
export { spawnReapable, reapTree, stopTree } from "./process-reaper.js";

// Sandbox providers (opt-in OS-level isolation for the agent subprocess)
export type {
  ResolvedSandbox,
  SandboxDetection,
  SandboxPolicy,
  SandboxProvider,
  WrappedCommand,
} from "./sandbox/types.js";
export {
  registerSandboxProvider,
  getSandboxProvider,
  listSandboxProviders,
} from "./sandbox/registry.js";
export {
  resolveSandbox,
  activeSandboxName,
  removedSandboxProviderMessage,
  type SandboxResolutionOptions,
} from "./sandbox/resolver.js";
export { detectSandboxProviders, type DetectedSandboxProvider } from "./sandbox/detect.js";
export { sandboxInheritsEnclosingSandbox, type SandboxNestingDecision } from "./sandbox/nesting.js";
export { probeCommand, unsupportedPlatform } from "./sandbox/probe.js";
export {
  decideHarnessSandbox,
  describeSandboxDecision,
  detectionForHarness,
  incompatibleSandboxMessage,
  pickAutoSandboxProvider,
  resolveHarnessSandboxDecision,
  type HarnessSandboxDecision,
  type HarnessSandboxDecisionInput,
  type ResolveHarnessSandboxDecisionOptions,
  type SandboxDecisionErrorReason,
} from "./sandbox/selection.js";
export {
  probeHarnessUnderSandbox,
  resetHarnessSandboxProbeCache,
  resolveProbeProvider,
  inheritedSandboxProbeProvider,
  probeHarnessForDecision,
  sandboxDecisionProbeProvider,
  firstActionableProbeLine,
  type HarnessSandboxProbeOptions,
  type HarnessSandboxProbeResult,
} from "./sandbox/harness-probe.js";
export {
  detectMiseShim,
  harnessCliPathEnvKey,
  miseShimFixHint,
  type MiseShimInfo,
} from "./sandbox/shim-detect.js";
export { NativeSandboxProvider } from "./sandbox/providers/native.js";
export {
  NonoSandboxProvider,
  describeNonoPack,
  resetNonoPackState,
  type NonoPackStatus,
} from "./sandbox/providers/nono.js";
export {
  defaultMuseCredentialPath,
  harnessStateAbsolutePaths,
  harnessStatePaths,
  museCredentialPath,
  resolveHomeDir,
} from "./sandbox/harness-state.js";
export { DockerSandboxProvider } from "./sandbox/providers/docker.js";
export { ContainerSandboxProvider } from "./sandbox/providers/container.js";
export {
  spawnAgent,
  applyNestingGuard,
  museCredentialGuard,
  buildDefaultSandboxPolicy,
  type SpawnAgentOptions,
  type SpawnedAgent,
  type AgentOutputSink,
  type AgentRunOutcome,
} from "./spawn-agent.js";

// Per-job memory limits
export { AGENT_CGROUP_PROCS_ENV, spawnInAgentCgroup } from "./agent-cgroup.js";

// Max-turns detection
export { detectMaxTurnsReached, findMaxTurnsReachedLine } from "./detect-max-turns.js";

// Usage/rate-limit detection
export {
  UsageLimitError,
  detectUsageLimit,
  resetHintToMs,
  type UsageLimitPeriod,
  type UsageLimitResult,
  type UsageLimitSource,
} from "./detect-usage-limit.js";

export { classifyHarnessLimit } from "./classify-limit.js";
export { classifyClaudeProviderBlock } from "./provider-block.js";
export type {
  AgentLimitEvent,
  AgentQuotaSnapshot,
  AgentRunUsage,
  AgentQuotaWindow,
  AgentTaskEvents,
  HarnessLimitExit,
} from "./limit-types.js";
export { PLAIN_OUTPUT_ENV } from "./task-events/decode-child.js";
export { collectStreamedRunEvents, type StreamedRunEvents } from "./task-events/streamed-run.js";
export { CLAUDE_SIGNED_OUT_MESSAGE } from "./task-events/claude-code.js";

export {
  classifyUsageLimitAtExit,
  createUsageLimitIdleWatch,
  detectFinalUsageLimit,
  finalLines,
  hasCompleteAgentResult,
  USAGE_LIMIT_IDLE_MS,
  withoutSandboxReport,
  type AgentExitOutput,
  type UsageLimitIdleWatch,
  type UsageLimitTimers,
} from "./usage-limit-at-exit.js";

// Incomplete implementation detection
export {
  detectIncompleteImplementation,
  type IncompleteImplementationResult,
} from "./detect-incomplete-implementation.js";
export {
  IMPLEMENTATION_SUMMARY_END,
  IMPLEMENTATION_SUMMARY_START,
} from "./implementation-summary.js";

// Open-question detection (agent blocked on user input)
export { detectOpenQuestions, type OpenQuestionsResult } from "./detect-open-questions.js";

// Assistant run features: event streaming, session resume, MCP config injection
export {
  InvalidRunOptionsError,
  UnsupportedHarnessFeatureError,
  assertRunFeaturesSupported,
  type HarnessFeature,
} from "./run-features.js";
export { createAgentEventStream, type AgentEventStream } from "./stream-events.js";
export { listAssistantHarnessNames, supportsAssistant } from "./assistant.js";

// Structured (JSON) output
export {
  UnsupportedStructuredOutputError,
  assertStructuredOutputSupported,
  parseStructuredOutput,
} from "./structured-output.js";
