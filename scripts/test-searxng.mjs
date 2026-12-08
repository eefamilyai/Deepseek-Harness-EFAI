#!/usr/bin/env node
/**
 * Run the node:test suites of `plugins/dsh-web-search-searxng` against the harness packages of the
 * upstream checkout.
 *
 *   node scripts/test-searxng.mjs [--upstream <dir>]
 *
 * The plugin is plain JavaScript with peer dependencies only. The tests import the peers by name, so
 * the script copies the plugin next to a `node_modules` whose three peers are junctions into the
 * workspace packages (`vendor/cordis`, `vendor/schemastery`, `packages/web/web`; the last one must be
 * built, which `scripts/build.ps1 -Stage artifacts` does).
 */
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)))
const args = process.argv.slice(2)
const UPSTREAM = resolve(args.includes('--upstream') ? args[args.indexOf('--upstream') + 1] : join(HERE, '.upstream'))
const work = join(UPSTREAM, '.searxng-test')

rmSync(work, { recursive: true, force: true })
mkdirSync(join(work, 'node_modules', '@deepseek-ai'), { recursive: true })
cpSync(join(HERE, 'plugins', 'dsh-web-search-searxng'), join(work, 'plugin'), { recursive: true })
const peers = [
  ['cordis', 'vendor/cordis'],
  ['schemastery', 'vendor/schemastery'],
  ['dsh-web', 'packages/web/web'],
]
for (const [name, target] of peers) {
  const directory = join(UPSTREAM, target)
  if (!existsSync(directory)) throw new Error(`test-searxng: ${directory} is missing; run the prepare and artifacts stages first`)
  symlinkSync(directory, join(work, 'node_modules', '@deepseek-ai', name), 'junction')
}
// Node resolves bare imports from the importing file's directory upwards, so the plugin sits inside `work`.
const run = spawnSync(process.execPath, ['--test', 'plugin/test/'], { cwd: work, stdio: 'inherit' })
rmSync(work, { recursive: true, force: true })
process.exit(run.status ?? 1)
