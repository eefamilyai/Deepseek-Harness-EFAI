# efai-desktop 0.2.2-rc.1

Merges upstream deepseek-harness 0.2.2-rc.1 (466 commits) and makes the installed app able to update itself.

## Install

Download `deepseek-harness-0.2.2-rc.1-win-x64-unsigned.exe`, close DeepSeek Harness, and run it. The installer is not code-signed, so Windows SmartScreen asks first: **More info -> Run anyway**. There is no `~/.dsh` migration in this release.

**Install this one by hand.** Builds up to 0.2.2-alpha.4 contain no update source, so they cannot update themselves; from this build on, the app checks the repository's Latest release and offers the next version in-app.

## Auto-update

An unsigned build embedded no `app-update.yml`, so the Desktop's update coordinator was disabled ("no packaged update source") and the app never looked for a newer version. The unsigned Windows installer now embeds the feed `https://github.com/eefamilyai/Deepseek-Harness-EFAI/releases/latest/download/` (channel `nightly`). Each release must therefore be the repository's **Latest** release (not marked pre-release) and carry `nightly.yml` and the `.blockmap` beside the installer. `DSH_DESKTOP_UPDATE_FEED_URL` overrides the feed at packaging time; `off` builds without one.

## Upstream 0.2.2-rc.1

- Automation tasks: upstream now ships a manual creation form (the **New** button's chevron: "Create in chat" / "Create manually"), a `schedule/create` Remote endpoint, and Cron/RRULE timing. The fork's own creation form was removed in favour of it. The primary **New** button starts a chat session again.
- Schedule tools are now `schedule_create`, `schedule_edit`, `schedule_list`, `schedule_view`. Off-peak sends (`peak-send`) were ported to the new schedule API and deliver into the sending session as before.
- Vendored Cordis 4.1.0 and the other vendor packages move to their 1.x/4.1 releases.

## Under the hood

- Seam with upstream: 83 -> 71 files; the schedule and liveshare patch groups are retired.
- The merge used a one-commit prep branch that reset the release-managed `version` lines, avoiding about 400 version conflicts.

## Validation

- `pnpm run build`: 10/10 gates, including host and client typecheck.
- `verify-fork-overlay`: 15 patches, seam frozen at 71.
- Fork package tests: 5 known failures (4 in `llm-kiln/tests/dsml.spec.ts`, 1 in `compaction-basic`), unchanged from alpha.4.
- Packaging: `package:win:x64:unsigned` produced the installer, `win-unpacked/resources/app-update.yml` (generic feed above) and `nightly.yml`.
- Not exercised: an installed older build updating through the feed; `test:snapshot:record` (needs `DEEPSEEK_API_KEY`).

Installer: 326,326,211 bytes.

SHA-256 of the installer: `9DF676708914619115EB0125F1544DA517844E1C3F9930ADD5685659CF4212FB`
