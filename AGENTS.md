# AGENTS.md

## Monorepo Overview

Bun-based monorepo with workspace packages under `packages/*`. The marketing site (devintern.com) and its server code live in a separate repository.

| Package                        | Role                                                                                                                          | Published       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `@getdevintern/code`           | CLI for task automation (`devintern`): Jira + multi-PM support, configurable AI agent                                         | yes             |
| `@getdevintern/pm`             | CLI for PM task/story creation (`devpm`): supports Jira, Linear, Trello, Azure DevOps, Asana, GitHub Issues, GitLab, Markdown | yes             |
| `@devintern/pm-desktop`        | Electron desktop app for `@getdevintern/pm`: multi-ticket AI task creation for your tracker                                   | no, private     |
| `@devintern/agent-harness`     | Shared agent harness abstraction                                                                                              | no, source-only |
| `@devintern/dashboard-ui`      | Local observability dashboard UI (Vite + React), bundled into `@getdevintern/code` at build time                              | no, source-only |
| `@devintern/auth`              | Shared Supabase auth utilities (CLI login/session)                                                                            | no, source-only |
| `@devintern/license-check`     | Shared license checking                                                                                                       | no, source-only |
| `@getdevintern/license-policy` | Shared entitlement policy and secretless Polar key validation                                                                 | no, source-only |
| `@devintern/text-formatter`    | Shared text formatting                                                                                                        | no, source-only |
| `@devintern/utils`             | Shared utilities (`fetchWithRetry`, CLI auto-update check, etc.)                                                              | no, source-only |
| `@devintern/task-trackers`     | Shared task tracker config and API clients (Jira, Linear, Trello, etc.)                                                       | no, source-only |
| `@devintern/workspace`         | Shared read access to the `~/.devintern` workspace (paths, a checkout's `[[repos]]` entry, its credentials)                   | no, source-only |

**Tooling:** Bun exclusively: runtime, package manager, bundler, and test runner. Do not use `node`, `npm`, `pnpm`, `jest`, or `vitest`.

## Developer Commands

```bash
# Root: Turborepo runs tasks across all packages
bun install
bun run build
bun run dev
bun run typecheck
bun run test            # everything except the offline e2e suite
bun run format
bun run lint

# Full offline e2e suite (several minutes; builds the CLI first; gates releases)
bun run test:e2e-local

# Bypass a cached result while troubleshooting
bun run turbo run test --filter='!@devintern/e2e' --force

# Single package
bun run --filter @getdevintern/code test
bun run --filter @getdevintern/pm build
```

**Pre-commit (lefthook):** runs `format` (with `stage_fixed`), then `lint`, then `typecheck` sequentially (not parallel). If you commit manually without lefthook, run them in that order.

## Package-Specific Notes

Packages with more involved rules keep their own `AGENTS.md` (listed under [References](#references)); read it before changing code there.

### `@getdevintern/code`

- Entry: `src/index.ts`; run locally: `bun start TASK-123`
- Build: `bun run build.ts`: bundles with `Bun.build`, then replaces shebang from `node` to `bun` in `dist/index.js`
- Tests: always `bun run test` from `packages/code`; bare `bun test` is refused. Single-file and filter usage, and the state isolation rules, are in `packages/code/AGENTS.md`
- Changing CLI output (next steps, hints, errors, `--json` fields, exit codes, dashboard API responses)? Update and run the offline e2e tests in `packages/e2e/tests/local` in the same change; they are not in PR CI. See "Offline e2e tests" in `packages/code/AGENTS.md`
- Uses `bun:sqlite` for the webhook queue

### `@getdevintern/pm`

- Entry: `index.ts` (flat, no `src/`); `ink` + `react` TSX in `lib/`; run locally: `bun run index.ts`
- Application code is portable: Node.js built-ins via `lib/runtime/`, no `Bun.*` runtime APIs. Build (`build.ts`) targets Node.js so the bundle runs under plain Node.js and Electron. Details in `packages/pm/AGENTS.md`

### `@devintern/pm-desktop`

- Electron app (electron-vite, React + shadcn/ui renderer) that reuses the pm engine. Runtime pins, packaging, releases, and analytics are in `packages/pm-desktop/AGENTS.md`

### Source-only shared packages

`agent-harness`, `auth`, `license-check`, `license-policy`, `text-formatter`, `utils`, `task-trackers`, `workspace`:

- No build step. `build` script just echoes.
- Consumed directly via `"exports": { ".": "./src/index.ts" }`.
- Other packages depend on them via `"workspace:*"`.

## TypeScript / Lint / Format

- Formatter: `oxfmt` (not Prettier)
- Linter: `oxlint` (not ESLint)
- Root `.oxlintrc.json` is the shared baseline; nested config discovery applies it to every package's `oxlint .`. Plugins: `typescript`, `unicorn`, `oxc`, `react`, `jsdoc`, `import`, `promise`. `categories.correctness` stays at `warn`; all configured `react/*` rules (including hooks) and enabled import hygiene rules (`import/no-cycle`, `no-duplicates`, `first`, etc.) are `error`. Export-layout rules (`import/group-exports`, `import/exports-last`) stay `off` — they ban the monorepo's inline `export function`/`export type` style. CommonJS is allowed only in `*.{cjs,cts}` via override. Noisy JSDoc `require-*` rules for typed codebases (`require-param-type`, `require-returns-type`, etc.) are off. Side-effect imports (CSS, `dotenv/config`) use `oxlint-disable-next-line import/no-unassigned-import` with a reason.
- Dead code: `bun run lint` also runs knip (`knip.json`) through `scripts/check-knip.ts`. Findings that predate it live in `knip-baseline.json`; a new unused file, export, type, or dependency fails lint, and so does a baseline entry that is no longer reported. After removing dead code, run `bun run lint:knip --update` to shrink the baseline. When knip misses a real entry point (a script copied or spawned by path, a plugin loaded at runtime), add it to `knip.json` instead of the baseline
- Size and complexity ratchet: `bun run lint` also runs `scripts/check-lint-ratchet.ts`, which lints source files (not tests or e2e helpers) against stricter targets than `.oxlintrc.json` (complexity 20, depth 4, 5 params, 4 nested callbacks, 800 lines per file, 200 per function, 60 statements). Existing violations are counted per file and rule in `lint-ratchet-baseline.json`; a file that gains one fails lint, and a count that drops must be recorded with `bun run lint:ratchet --update`. Fix a regression by splitting along a real seam (a cohesive module or function), not with a `helpers.ts` dump or an options object that only dodges `max-params`. When a rule has no baseline entries left, move its target into `.oxlintrc.json`
- Claude plugin policy: `bun run lint` also runs `scripts/check-plugin-policy.ts` over `plugins/**`. It counts lines per file in the categories the plugin directory reviews by hand (credentials, outbound data, remote links, instructions to read or follow a remote page, package installs, bundled code) against `plugin-policy-baseline.json`. A count that goes up fails lint: drop the line, or run `bun run lint:plugin-policy --update` and make sure the category's `justifications` entry (the text for a directory appeal) still covers it. Prefer putting needed steps in the skill over sending the agent to a docs URL. CI also runs `bun run validate:plugin` (`claude plugin validate --profile directory --strict`). The Claude plugin directory reads the plugin from the `plugin-release` branch, not `main` (every new commit on the tracked ref becomes a new directory version and closes any open appeal). To ship a plugin update to the directory, move `plugin-release` to a `main` commit on purpose: `git push origin <sha>:plugin-release`
- Strict TypeScript with `bun-types`, `moduleResolution: bundler`, `allowImportingTsExtensions: true`
- Typecheck: every `typecheck` script runs `bun check`, Bun's built-in checker, which follows TypeScript 7 defaults. A `tsconfig.json` must list its global types in `types` (usually `["bun-types"]`; nothing is included implicitly) and cannot use `baseUrl`. The `typescript` devDependency stays for editors, knip, and the `tsc` step in the `pm` and `pm-desktop` builds. Do not add a `check` script to a `package.json`: `bun check` would run it instead of the type checker
- `packages/code` has `noUncheckedIndexedAccess: false` (differs from `packages/pm` which enables it)
- Coding standards: [CODING_STANDARDS.md](CODING_STANDARDS.md) — parse external data into a named domain type where it crosses the boundary. `.oxlintrc.json` enforces `typescript/no-explicit-any` and `typescript/ban-types`; only tests are exempt

## Documentation

Product documentation lives in `docs/{code,pm}` and is also rendered at https://devintern.com/docs. Update the relevant Markdown guide when changing user-facing CLI behavior, flags, or environment variables.

Write docs for people installing and operating DevIntern, not for contributors:

- Cover what a feature does, when to use it, how to turn it on, the settings users actually set (with defaults), and fixes for common problems. Add new content to the page that owns the topic and link to it from elsewhere instead of repeating it.
- Leave out implementation internals: queue or database mechanics, retry and backoff algorithms, race conditions, internal file layouts, and step-by-step code paths. Those belong in code comments or `packages/*/AGENTS.md`.
- Keep it short: one example per concept, tables for lists of options, no long sample output. Put niche settings in a compact reference table instead of a new prose section.
- Keep page slugs stable, because the product and the website link to them. If a page grows past about 250 lines, split it: the original page becomes an overview that links to the new pages, and each new page gets full frontmatter. When you move or rename a heading, update every link to its old anchor.

## References

- `packages/code/AGENTS.md`: detailed architecture for `@getdevintern/code` (workflows, module layout, config, test runner and state isolation)
- `packages/pm/AGENTS.md`: portable runtime rules (`lib/runtime/` helpers), CLI patterns, harness switching
- `packages/pm-desktop/AGENTS.md`: Electron runtime pins, packaging, releases, auto-update, analytics

`AGENTS.md` is the only agent instruction file in this repo: Claude Code (v2.1.281+), Codex, and other agents all read it, including the nested ones. Do not add a `CLAUDE.md`; `bun run lint` fails on a tracked one. For private notes use an untracked `CLAUDE.local.md` with Claude Code's Project instructions setting at `claude-md-and-agents-md` (otherwise its presence stops `AGENTS.md` from loading).
