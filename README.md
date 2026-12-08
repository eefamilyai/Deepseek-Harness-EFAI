# DeepSeek Harness EFAI plugins

The EFAI additions to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), as external plugins. This repository holds **only** the plugins, the Python Kiln runtime, and the scripts that build and install them. The harness itself is the unmodified upstream release named in [`UPSTREAM`](UPSTREAM).

## Install

```powershell
irm https://raw.githubusercontent.com/eefamilyai/Deepseek-Harness-EFAI/master/install.ps1 | iex
```

[`install.ps1`](install.ps1) downloads the latest GitHub release, installs the desktop app if it is missing, unpacks the plugin bundle to `%LOCALAPPDATA%\dsh-efai\bundle`, registers it in the `general` profile with `dsh plugin add`, and provisions the Python runtime with `uv`. Run it again to update the plugins. Start the app once before the first run so it creates the profile.

The bundle shows up as **dsh-efai** in the Plugins tab. Options: `-Profile <name>`, `-Tag <release tag>`, `-SkipApp`, `-UpdateApp`, `-SkipPython`, `-Bundle <zip>` (a local zip instead of a download).

## Which profile

The stock desktop app always boots the `desktop` profile (`~/.dsh/profiles/desktop`), so that is where `install.ps1` installs by default (`-Profile` or `DSH_DESKTOP_PROFILE` choose another). The old source-fork build booted whatever `DSH_DESKTOP_PROFILE` named (`general` here); a profile it left behind is repaired by `install.ps1` (`tools/repair-profile.mjs`): dead fork bundle names are removed and `disabled: true` rows that only existed to mount a replacement build from a checkout are dropped, with the originals saved as `*.efai-backup`. Restart the app completely (also from the tray) after installing: bundle changes load at start.

`profile-sync` is installed but switched off. It copies bundle lists and `disabled` flags into every profile under `~/.dsh`, which is how a stale profile breaks the others. Turn it on in Plugins if you want that.

## Updates

- **The app.** The installer is built from upstream's source at the tag in `UPSTREAM`, unsigned, with one build-time change: its update feed points at this repository's releases (`releases/latest/download/nightly.yml`). Settings, "Check for updates" then offers the newest release. The release must be the repository's **Latest** (never marked pre-release), and must attach the installer, its `.blockmap`, and `nightly.yml`/`stable.yml`/`develop.yml`.
- **The plugins.** Re-run `install.ps1`.
- DeepSeek's own signed installer (`download.deepseek.com`) updates from DeepSeek's feed and is a separate product line; at the time of writing that feed is behind the alpha tags.

## What is in here

| Path | What |
| --- | --- |
| `packages/**` | The plugins, one workspace package each (same `group/name` layout as upstream). `packages/bundle/efai-base` and `efai-web` hold the Loader rows that mount them. |
| `python/kiln` | The Python sidecar the kernel tool and the Kiln providers run. |
| `desktop/` | The update feed module and build environment for the desktop installer. |
| `scripts/overlay.mjs` | Lays the plugins over an upstream checkout so upstream's tooling builds them. |
| `scripts/build.ps1` | `prepare`, `artifacts`, `plugins`: clone upstream, build it with the plugins, stage the bundle. |
| `scripts/stage.mjs` | Assembles `dist/dsh-efai` (the bundle) from the built packages. |
| `scripts/desktop.mjs` | Builds the stock desktop installer with the update feed. |
| `scripts/release.ps1` | Builds everything and writes `dist/release/` plus the `gh` command. |
| `scripts/sync-nas.ps1` | Mirrors this source to the NAS over ssh. |
| `docs/TRIAGE.md` | What happened to each upstream file the old fork patched. |

## Session tools

Two plugins give the model its own history and other sessions.

- `tool-session-transcript` (`transcript_outline`, `transcript_read`, `transcript_search`): reads the full stored transcript of a session, including what compaction removed from context. Reads the caller's own session by default, any other by id.
- `tool-session-link` (`session_find`, `session_status`, `session_message`): finds other sessions and messages them. The target reads the message as a request from another agent, an idle or stored session wakes, and `wait_seconds` returns its reply. The `@` session tag in the composer gives the model a session id to use.

Per-plugin settings are in each package's README.

## Build

Needs Node `^24.22.3`, PowerShell 7 on `PATH` (the desktop packaging gate requires it), git, and about 15 GB free on a local disk. Do not build on a network share.

```powershell
pwsh scripts/release.ps1          # everything; or run the stages by hand:
pwsh scripts/build.ps1 -Stage all # prepare + artifacts + plugins
node scripts/stage.mjs            # dist/dsh-efai
node scripts/desktop.mjs --upstream .stock
```

To move to a newer upstream tag: change `UPSTREAM`, delete `.upstream/` and `.stock/`, build, fix what the typecheck reports, run the plugin tests (`pnpm exec vitest run packages/...` inside `.upstream`).

## How the bundle works

A bundle is an npm package whose `dsh.bundle.patch` lists Cordis patch layers; `dsh plugin add <dir>` links it into a profile. `dsh-efai` carries every plugin in its own `node_modules/@deepseek-ai/`. Each plugin's dependencies on harness packages (cordis, schemastery, the capability seams) are peer dependencies, so the running harness supplies the single shared instance. `engines.dsh` in [`package.json`](package.json) is the range of harness versions the bundle accepts.
