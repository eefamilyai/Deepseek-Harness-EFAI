#!/usr/bin/env node
/**
 * Build the stock desktop app of the upstream tag as an unsigned Windows installer that checks this
 * repository's GitHub releases for updates.
 *
 *   node scripts/desktop.mjs [--upstream <dir>] [--out <dir>] [--patch-only]
 *
 * Upstream builds an update feed only for signed packages, which it publishes to DeepSeek's own
 * download origin. An unsigned build therefore embeds no feed and its updater stays disabled. This
 * script makes ONE build-time change to the checkout (never to a committed tree): `desktop/efai-update-feed.mjs`
 * is copied beside `electron-builder-config.mjs` and the config's `publish` list falls back to it for
 * an unsigned Windows build. Nothing else of upstream is edited, so the installed app is the upstream
 * source of the tag in `UPSTREAM`.
 *
 * Outputs (in `<out>`): the installer, its blockmap, and the channel feed files electron-updater reads
 * (`nightly.yml`, copied as `stable.yml` and `develop.yml` so any channel selection finds one).
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)))
const args = process.argv.slice(2)
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const UPSTREAM = resolve(option('--upstream', join(HERE, '.upstream')))
const OUT = resolve(option('--out', join(HERE, 'dist', 'desktop')))
const scripts = join(UPSTREAM, 'apps', 'desktop', 'scripts')
const configPath = join(scripts, 'electron-builder-config.mjs')

/**
 * Replace one anchor exactly once, or fail so an upstream rewrite is noticed rather than skipped.
 * @param {string} text - File contents.
 * @param {string} anchor - Literal text that must occur exactly once.
 * @param {string} replacement - Text to put in its place.
 * @returns {string} The patched text.
 */
function replaceOnce(text, anchor, replacement) {
  const first = text.indexOf(anchor)
  if (first < 0 || text.indexOf(anchor, first + 1) >= 0) {
    throw new Error(`desktop: expected exactly one occurrence of ${JSON.stringify(anchor.slice(0, 70))} in electron-builder-config.mjs; the upstream file changed`)
  }
  return text.replace(anchor, () => replacement)
}

copyFileSync(join(HERE, 'desktop', 'efai-update-feed.mjs'), join(scripts, 'efai-update-feed.mjs'))
copyFileSync(join(HERE, 'desktop', 'efai-update-feed.d.mts'), join(scripts, 'efai-update-feed.d.mts'))
copyFileSync(join(HERE, 'desktop', 'env.windows'), join(UPSTREAM, 'apps', 'desktop', '.env.windows'))

// The Windows Computer Use helper is a .NET project, restored through the user's NuGet sources. A stale
// machine-wide source (a local folder that no longer exists) fails the restore with NU1301, so the build
// tree pins nuget.org alone.
const nugetConfig = join(UPSTREAM, 'nuget.config')
if (!existsSync(nugetConfig)) {
  writeFileSync(nugetConfig, '<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n  <packageSources>\n    <clear />\n    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />\n  </packageSources>\n</configuration>\n')
}

let config = readFileSync(configPath, 'utf8')
if (!config.includes('resolveEfaiUpdateFeed')) {
  config = replaceOnce(
    config,
    "import { resolveDesktopBuildCommit } from './desktop-build-commit.mjs'\n",
    "import { resolveEfaiUpdateFeed } from './efai-update-feed.mjs'\nimport { resolveDesktopBuildCommit } from './desktop-build-commit.mjs'\n",
  )
  config = replaceOnce(
    config,
    "publish: update === undefined ? null : [{ provider: 'generic', url: update.publicUrl, channel: update.channel }],",
    "publish: update === undefined ? efaiFeedPublish(unsigned ? resolveEfaiUpdateFeed(env, resolvedPlatform) : undefined) : [{ provider: 'generic', url: update.publicUrl, channel: update.channel }],",
  )
  config += `
/**
 * Express the unsigned-installer update feed as an electron-builder publish list.
 * @param {{ url: string, channel: 'nightly' } | undefined} feed - Resolved feed.
 * @returns {null | Array<{ provider: 'generic', url: string, channel: 'nightly' }>} Publish list; null embeds no update source.
 */
function efaiFeedPublish(feed) {
  return feed === undefined ? null : [{ provider: 'generic', url: feed.url, channel: feed.channel }]
}
`
  writeFileSync(configPath, config)
  console.log('desktop: patched electron-builder-config.mjs')
} else {
  console.log('desktop: electron-builder-config.mjs already patched')
}
if (args.includes('--patch-only')) process.exit(0)

const pnpmJs = join(process.env.USERPROFILE ?? '', '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
const [command, ...commandArgs] = existsSync(pnpmJs)
  ? [process.execPath, pnpmJs]
  : [process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm']
const build = spawnSync(command, [...commandArgs, '--filter', '@deepseek-ai/dsh-desktop', 'run', 'package:win:x64:unsigned'], {
  cwd: UPSTREAM,
  stdio: 'inherit',
  env: { ...process.env, CI: '1' },
  shell: false,
})
if (build.status !== 0) throw new Error(`desktop: packaging failed (${build.status})`)

const artifacts = join(UPSTREAM, 'apps', 'desktop', '.desktop-build', 'targets', 'win-x64', 'unsigned-artifacts')
if (!existsSync(artifacts)) throw new Error(`desktop: ${artifacts} was not produced`)
mkdirSync(OUT, { recursive: true })
for (const name of readdirSync(artifacts)) {
  if (/\.(exe|blockmap|yml)$/.test(name)) cpSync(join(artifacts, name), join(OUT, name))
}
if (existsSync(join(OUT, 'nightly.yml'))) {
  for (const channel of ['stable', 'develop']) copyFileSync(join(OUT, 'nightly.yml'), join(OUT, `${channel}.yml`))
}
console.log(`desktop: installer and feed files are in ${OUT}`)
