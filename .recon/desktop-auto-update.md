# Desktop auto-update does not work in fork builds

## Finding

The installed app (`%LOCALAPPDATA%\Programs\DeepSeek Harness`) has no `resources/app-update.yml`.
`DesktopUpdateCoordinator.enabled` requires that file, so every update check fails with
"this application has no packaged update source" and the app never offers an update.

Cause: `apps/desktop/scripts/electron-builder-config.mjs` builds the feed only for a signed package
(`const update = unsigned ? undefined : resolveDesktopAutoUpdateConfig(...)`, `publish: update === undefined ? null : ...`),
and the fork only ships `package:win:x64:unsigned`. Upstream's feed is also its own COS bucket, which the fork cannot publish to.

## Fix

- `apps/desktop/scripts/fork-update-feed.mjs` (fork-owned): the unsigned Windows build embeds a generic feed
  `https://github.com/eefamilyai/Deepseek-Harness-EFAI/releases/latest/download/` on channel `nightly`.
  `DSH_DESKTOP_UPDATE_FEED_URL` overrides it; `off` disables it.
- `electron-builder-config.mjs`: one marked seam edit (`DSH-FORK(desktop)`) that uses it as `publish` for an unsigned build.
  electron-builder then writes `resources/app-update.yml` and `nightly.yml` + `.blockmap` beside the installer.
- `apps/desktop/tests/fork-update-feed.spec.ts` covers the resolver and the unsigned configuration.
- `EFAI.md` documents the release requirements.

## Release requirements

- Mark the GitHub release **Latest** (not pre-release): `releases/latest/download/` skips pre-releases.
- Attach `nightly.yml`, the installer and `<installer>.blockmap` to the release.
- Builds up to 0.2.2-alpha.4 have no update source; install the first feed-enabled build by hand.
- Not exercised: a real `package:win:x64:unsigned` run and an installed-app update (needs the full packaging toolchain).
