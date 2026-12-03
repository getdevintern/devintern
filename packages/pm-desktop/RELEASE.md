# pm-desktop releases

Versioned process for cutting installable `@devintern/pm-desktop` builds for macOS and Linux, including the public auto-update feed.

Product source and the binary update feed are both maintained in `getdevintern/devintern`. Installable releases remain separate from npm package publishing.

## Public releases

Public macOS artifacts are Developer ID signed and notarized. The release job verifies the signature, stapled notarization ticket, and Gatekeeper acceptance for both Apple silicon and Intel before it uploads artifacts.

Releases publish themselves: pushing a `pm-desktop-v*` tag runs CI, which packages, verifies, smoke-launches the packaged app on Linux and macOS, and then publishes the GitHub Release. If any step fails, the release is never published (at most a draft is left behind). No manual undraft step is needed.

| Expectation     | Detail                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Linux**       | AppImage / `.deb`; platform signing is not required                                                                                                                                     |
| **macOS**       | Signed and notarized DMG / ZIP for a Gatekeeper-verified install                                                                                                                        |
| **Update feed** | Same public release assets include `latest-mac.yml` / `latest-linux.yml` + blockmaps so packaged installs can discover updates once the release is **published** (not draft/prerelease) |

Local packaging can still run without Apple credentials for contributor testing, but those unsigned artifacts are not public releases.

## Cut a release

1. **Bump version** in `packages/pm-desktop/package.json` (semver). Keep it in sync with any tag you push.
2. **Commit** the bump on the release branch / main.
3. **Tag** (example):
   ```bash
   git tag pm-desktop-v0.2.0
   git push origin pm-desktop-v0.2.0
   ```
4. **Package** on each OS (native runners — do not cross-compile macOS), or let CI do it:

   ```bash
   # Linux runner / machine
   bun install
   bun run --filter @devintern/pm-desktop package:linux

   # macOS runner / machine
   bun run --filter @devintern/pm-desktop package:mac
   ```

5. **CI packaging, smoke, and publish** (`.github/workflows/pm-desktop-release.yml` on `pm-desktop-v*` tags):
   - Builds installers on Linux / macOS (including `latest-mac.yml` / `latest-linux.yml` and `*.blockmap`).
   - The macOS job requires signing and notarization credentials, then verifies both app bundles with `codesign`, `stapler`, and `spctl`.
   - Verifies every artifact URL in `latest-*.yml` has an exact filename match. This catches GitHub filename normalization mismatches that would break auto-update downloads.
   - **Launch smoke:** starts the packaged app in smoke mode (see [Launch smoke](#launch-smoke)): the extracted AppImage under `xvfb-run` on Linux, and the runner's native-arch `DevIntern PM.app` on macOS. Each run has a hard timeout.
   - Uploads artifacts, creates the GitHub Release as a draft, and checks that the expected assets are attached: `latest-mac.yml`, `latest-linux.yml`, a Linux `.AppImage`, and a `.dmg` + `.zip` with matching `.blockmap` per mac arch (x64, arm64). Asset names must carry the tag's version, so a tag that does not match `package.json` fails here.
   - **Publishes** the release (not draft, not prerelease) so `electron-updater` sees it.
   - `workflow_dispatch` runs package and smoke-test only; they never create or publish a release.
6. **If CI fails**, nothing is published. Fix the cause, bump the version, and push a new tag (or delete and re-push the same tag if nothing shipped). A leftover draft from a failed asset check can be deleted on the releases page.
7. **Optional spot checks** after publishing: see [Smoke checks](#smoke-checks).

## Auto-update (electron-updater)

Packaged installs check GitHub Releases on **`getdevintern/devintern`** (see `electron-builder.yml` `publish.owner` / `publish.repo` and `package.json#repository`) on launch (after a short delay) and about every 6 hours, and **download updates automatically** when one is found. A banner surfaces when the update is ready to install (Restart & install / Later); a downloaded update is also applied on the next normal quit. About retains a lightweight manual **Check for updates** for power users; Settings has no Updates section. Dev / unpackaged builds no-op (`phase: disabled`) — no network calls, no error spam.

| Platform  | Auto-update path                | Gap / notes                                                                                    |
| --------- | ------------------------------- | ---------------------------------------------------------------------------------------------- |
| **macOS** | `.zip` (+ `latest-mac.yml`)     | Signed and notarized update path; DMG is the manual-install fallback.                          |
| **Linux** | AppImage (+ `latest-linux.yml`) | Primary Linux auto-update path. `.deb` installs need a manual upgrade (or reinstall AppImage). |

Windows packaging / auto-update is out of scope for now.

Settings (`userData/settings.json`: last project, recent PM-ready projects, analytics opt-out, snooze) live **outside** the app bundle and survive updates. Choosing **Later** snoozes prompts for that version for 24 hours; a mid-agent-run restart asks for confirmation first.

**Signing vs public feed:** Local packaging can emit update metadata without certificates, but release CI requires and verifies macOS signing/notarization before publishing.

## What gets produced

| Platform | Typical files under `release/`                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------- |
| Linux    | `DevIntern-PM-<ver>-linux-*.AppImage`, `.deb`, `latest-linux.yml`                                        |
| macOS    | `DevIntern-PM-<ver>-mac-<arch>.dmg`, `DevIntern-PM-<ver>-mac-<arch>.zip`, `latest-mac.yml`, `*.blockmap` |

Local builds work without signing secrets. Release CI fails closed when macOS signing or notarization credentials are missing. Windows packaging is out of scope for now.

## Launch smoke

Run the app with `--smoke-test` (or `PM_DESKTOP_SMOKE_TEST=1`). It starts normally, waits for the main window's React root to render, prints `PM_DESKTOP_SMOKE_OK <version>`, and exits 0. A load failure, renderer crash, error-boundary screen, uncaught main-process error, or 60 s timeout prints `PM_DESKTOP_SMOKE_FAIL <reason>` and exits 1. Smoke mode uses a throwaway temp settings directory and skips auto-update, analytics, error reporting, and Quick Capture, so it is safe to run on a machine with a real install.

To reproduce the CI check locally on Linux:

```bash
bun run --filter @devintern/pm-desktop package:linux
cd packages/pm-desktop
(mkdir -p /tmp/pm-smoke && cd /tmp/pm-smoke && "$OLDPWD"/release/DevIntern-PM-*-linux-x86_64.AppImage --appimage-extract >/dev/null)
bun run smoke:launch -- xvfb-run --auto-servernum /tmp/pm-smoke/squashfs-root/AppRun --no-sandbox --smoke-test
```

Without `xvfb-run`, append `--ozone-platform=headless` to the app's flags instead. On macOS, run `release/mac-arm64/DevIntern\ PM.app/Contents/MacOS/DevIntern\ PM --smoke-test`.

## Smoke checks

Optional manual spot checks after CI has published a release. They are not a release gate; run them when a change touches installers, signing, or auto-update.

1. **Linux install:** Download AppImage (or `.deb`) from the published `getdevintern/devintern` release → run / install → app launches.
2. **macOS install:** Download the DMG from the same release → install → confirm it opens normally under Gatekeeper → app launches.
3. **Update discovery (when N+1 exists):**
   - Install packaged build **N** from a previous published release.
   - Tag **N+1** and let CI publish it on the public repo (same feed).
   - Launch N → wait for background check or use About → **Check for updates** → status should show the newer version (download / ready-to-install depending on platform).
   - **Linux AppImage:** confirm Restart & install (or quit + relaunch) lands on N+1; Settings survive.
   - **macOS:** confirm Restart & install (or quit + relaunch) lands on N+1 and Settings survive.
   - **First release named `DevIntern PM.app`:** start from 0.9.8, then confirm the updater replaces `DevIntern-PM.app`, launches the spaced bundle name, and does not leave a duplicate app in `/Applications`.

## CI configuration

Configure these on the repo / environment that runs `.github/workflows/pm-desktop-release.yml`. Build-time values are compiled into the distributed application and are not confidential. The release workflow fails when signing/notarization credentials are incomplete.

### Analytics (build-time)

| Repository setting | Kind             | Maps to env                                                                                                                                                                             |
| ------------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTHOG_API_KEY`  | Actions secret   | Baked into the main bundle via `electron.vite.config.ts` at package time. Use the PostHog project API key, not a personal API key. Missing → analytics permanently no-op in that build. |
| `POSTHOG_HOST`     | Actions variable | Optional; defaults to `https://us.i.posthog.com` when unset. The existing Actions secret remains a compatibility fallback.                                                              |

Error reporting uses the baked-in DevIntern Sentry DSN from `@devintern/utils`. Users can opt out via Settings (shares the analytics toggle) or by setting `SENTRY_DISABLED=1`.

### GitHub OAuth (build-time)

| Repository setting                  | Kind             | Maps to env                                                                                                                                                                                                      |
| ----------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PM_DESKTOP_GITHUB_OAUTH_CLIENT_ID` | Actions variable | Maps to `GITHUB_OAUTH_CLIENT_ID`, the public GitHub App client ID baked into the main bundle. Missing → GitHub OAuth sign-in is hidden; PAT sign-in remains available. Do not configure or ship a client secret. |

### macOS (Apple Developer) — required

| Secret                                   | Maps to env                                                |
| ---------------------------------------- | ---------------------------------------------------------- |
| `PM_DESKTOP_CSC_LINK`                    | `CSC_LINK` (base64 `.p12` of **Developer ID Application**) |
| `PM_DESKTOP_CSC_KEY_PASSWORD`            | `CSC_KEY_PASSWORD`                                         |
| `PM_DESKTOP_APPLE_ID`                    | `APPLE_ID`                                                 |
| `PM_DESKTOP_APPLE_APP_SPECIFIC_PASSWORD` | `APPLE_APP_SPECIFIC_PASSWORD`                              |
| `PM_DESKTOP_APPLE_TEAM_ID`               | `APPLE_TEAM_ID`                                            |

API-key notarization alternative: `PM_DESKTOP_APPLE_API_KEY_ID`, `PM_DESKTOP_APPLE_API_ISSUER`, and either `PM_DESKTOP_APPLE_API_KEY` (`.p8` body — materialized to a temp file at notarize time) or set `APPLE_API_KEY_FILE` to a path to the `.p8` on the runner. Notarization is skipped unless mac signing secrets (`PM_DESKTOP_CSC_*`) are also set.

### Linux

No signing secrets required.

## Release readiness checklist

1. [ ] All macOS signing/notarization secrets are configured
2. [ ] `package.json` version matches the tag `pm-desktop-vX.Y.Z`
3. [ ] CI package matrix is green, including both launch smoke steps
4. [ ] The release job published the release with Linux + macOS installers, `latest-mac.yml` / `latest-linux.yml`, and blockmaps
5. [ ] Optional: [smoke checks](#smoke-checks) on fresh installs, and for N+1 an in-app update → download → restart that keeps Settings

## Related

- Packaging scripts & env reference: [README.md](./README.md)
- Config: `electron-builder.yml`, `build/notarize.cjs`, `scripts/signing-env.ts`
- Smoke mode: `src/main/smoke-test.ts`, `src/main/smoke-run.ts`, `scripts/smoke-launch.ts`
- Workflow: `../../.github/workflows/pm-desktop-release.yml`
