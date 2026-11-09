# DeepSeek Harness — EFAI Desktop fork

This repository is a fork of [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) built and released as a **Windows Desktop app** with the fork's plugins included. The upstream README still describes the shared core; this file describes what the fork adds and how to install it.

## Install

Download `deepseek-harness-<version>-win-x64-unsigned.exe` from the [releases page](https://github.com/eefamilyai/Deepseek-Harness-EFAI/releases) and run it. The installer is not code-signed, so Windows SmartScreen asks first: choose **More info → Run anyway**.

On first start the Desktop puts the fork's bundles on its profile, so every plugin below is active without any setup. A profile that already lists them is left as it is.

## What the fork adds

| Area | What you get |
|---|---|
| Peak hours | A pill under the composer, and a dialog before a DeepSeek API message is sent at peak price: send anyway, schedule for when peak ends, or keep editing. Deferred messages queue or merge. |
| Providers | A show/hide switch on every provider card; providers and plugin switches are kept the same across profiles. |
| Sites | The `site` tool and kernel helpers publish agent-built pages at `https://<name>.dshai.reggilion.com` (needs `DESEC_TOKEN` and `CLOUDFLARE_PAGES_TOKEN`; see `packages/web/tool-sites/README.md`). |
| Kernel | A persistent Python kernel (Kiln) with file, search, vision, and real-window input helpers. |
| Automation tasks, accounts, personalization | Scheduled tasks, DeepSeek web-account pool, and appearance settings including window transparency. |

The Profiles and Skills tabs are switched off; see `EFAI-REMOVED-PLUGINS.md` to add them back.

## Build the installer

```sh
pnpm install
pnpm run build
cd apps/desktop
pnpm run package:win:x64:unsigned
```

The installer is written to `apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/`. Packaging needs `apps/desktop/.env.windows` (copy `.env.windows.example`; the fork's build sets `DSH_DESKTOP_APP_ID=com.eefamilyai.dsh`, `DSH_DESKTOP_AUTO_UPDATE_ENV=production`, and `DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN=https://harness.deepseek.com`). On a machine where `pnpm` is the standalone executable, run the package script through a JavaScript pnpm (`node path/to/pnpm.mjs run package:win:x64:unsigned`).

## Updates

An unsigned installer embeds an update feed (`apps/desktop/scripts/fork-update-feed.mjs`), so the installed app checks for a newer version on its own and offers to download and install it. The feed is `https://github.com/eefamilyai/Deepseek-Harness-EFAI/releases/latest/download/nightly.yml`: GitHub redirects `releases/latest/download/<file>` to the assets of the newest release that is **not** marked pre-release. Consequences for a release:

- Publish it as the repository's **Latest** release (`gh release create ... --latest`, never `--prerelease`). The version number may still carry `-alpha.N` or `-rc.N`.
- Attach `nightly.yml` and `<installer>.blockmap` next to the installer. All three are written to `apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/`; without `nightly.yml` the app sees no update.
- A build made before this feed existed (0.2.2-alpha.4 and earlier) has no update source. Install the first feed-enabled build by hand once; later builds update themselves.

`DSH_DESKTOP_UPDATE_FEED_URL` overrides the feed base (an HTTPS URL) when packaging; `off` builds without an update source.

## How the fork is kept apart from upstream

Fork code lives in fork-owned packages and two bundles (`packages/bundle/efai-base`, `packages/bundle/efai-web`). Edits to files upstream also owns are recorded as patches under `local-overlay/` and checked by `pnpm run verify-fork-overlay`; see `local-overlay/README.md` and `HARNESS-EDITS.md`.
