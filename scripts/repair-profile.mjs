#!/usr/bin/env node
/**
 * Repair a DeepSeek Harness profile that an older build of this project left behind.
 *
 *   node repair-profile.mjs <profile directory> [--dry-run]
 *
 * Two files are edited, each saved once as `<file>.efai-backup` first:
 *
 * `package.json`
 *   - bundles and dependencies naming packages that no stock install ships
 *     (`dsh-efai-base`, `dsh-efai-web`, the retired schedule and agent-team-profile bundles) are removed:
 *     they cannot be resolved, and a dependency on one makes every later `dsh plugin add` fail;
 *   - `dependencies` entries for in-box bundles (`dsh-experimental-voice-input-bundle`) are removed: those
 *     resolve from the installation, and a `*` dependency would fetch a different build from npm.
 *
 * `cordis.patch.yml` (comments and `!!js` expressions are kept)
 *   - `{ id: ui-tool | ui-flow-accents | tool-sites | kernel-python, disabled: true }` is dropped. Older builds
 *     disabled those rows to mount a replacement build from a source checkout; with the replacement gone
 *     the switch only removes the tool-call tree, the row colours, the site tool or the Python kernel;
 *   - `insert` entries whose `name` points into a `deepseek-kernel-harness` checkout are dropped.
 *
 * The script runs under any Node 24 (the installer uses the desktop app's own runtime) and takes `yaml`
 * from the bundle it ships in.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isMap, isSeq, parseDocument } from 'yaml'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const profile = resolve(args.find(arg => !arg.startsWith('--')) ?? '')
if (!existsSync(join(profile, 'package.json'))) {
  console.error(`repair-profile: ${profile} has no package.json`)
  process.exit(2)
}

const LEGACY_BUNDLES = new Set([
  '@deepseek-ai/dsh-efai-base',
  '@deepseek-ai/dsh-efai-web',
  '@deepseek-ai/dsh-experimental-agent-team-profile',
  '@deepseek-ai/dsh-experimental-schedule-bundle',
])
const IN_BOX_DEPENDENCIES = new Set(['@deepseek-ai/dsh-experimental-voice-input-bundle'])
const REPLACED_ROWS = new Set(['ui-tool', 'ui-flow-accents', 'tool-sites', 'kernel-python'])
const CHECKOUT = /deepseek-kernel-harness/i

const changes = []

/**
 * Write a file after saving its first-seen content beside it.
 * @param {string} file - Path to replace.
 * @param {string} text - New content.
 */
function save(file, text) {
  if (dryRun) return
  if (!existsSync(`${file}.efai-backup`)) copyFileSync(file, `${file}.efai-backup`)
  writeFileSync(file, text)
}

const manifestPath = join(profile, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const bundles = manifest.dsh?.profile?.bundles
if (Array.isArray(bundles)) {
  const kept = bundles.filter(name => !LEGACY_BUNDLES.has(name))
  if (kept.length !== bundles.length) {
    changes.push(`bundles: removed ${bundles.filter(name => LEGACY_BUNDLES.has(name)).join(', ')}`)
    manifest.dsh.profile.bundles = kept
  }
}
if (manifest.dependencies !== undefined) {
  for (const name of Object.keys(manifest.dependencies)) {
    if (LEGACY_BUNDLES.has(name) || IN_BOX_DEPENDENCIES.has(name)) {
      changes.push(`dependencies: removed ${name}`)
      delete manifest.dependencies[name]
    }
  }
}
if (changes.length > 0) save(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

const patchPath = join(profile, 'cordis.patch.yml')
if (existsSync(patchPath)) {
  const document = parseDocument(readFileSync(patchPath, 'utf8'))
  const root = document.contents
  let edited = false
  if (isSeq(root)) {
    for (let index = root.items.length - 1; index >= 0; index -= 1) {
      const item = root.items[index]
      if (!isMap(item)) continue
      const id = item.get('id')
      if (typeof id === 'string' && REPLACED_ROWS.has(id) && item.get('disabled') === true) {
        item.delete('disabled')
        if (item.items.length === 1) root.items.splice(index, 1)
        changes.push(`cordis.patch.yml: ${id} is enabled again`)
        edited = true
        continue
      }
      const insert = item.get('insert')
      if (isSeq(insert)) {
        for (let position = insert.items.length - 1; position >= 0; position -= 1) {
          const entry = insert.items[position]
          const name = isMap(entry) ? entry.get('name') : undefined
          if (typeof name === 'string' && CHECKOUT.test(name)) {
            insert.items.splice(position, 1)
            changes.push(`cordis.patch.yml: dropped the checkout-mounted row ${isMap(entry) ? entry.get('id') : name}`)
            edited = true
          }
        }
        if (insert.items.length === 0) root.items.splice(index, 1)
      }
    }
  }
  if (edited) save(patchPath, String(document))
}

for (const change of changes) console.log(`${dryRun ? '[dry run] ' : ''}${profile}: ${change}`)
if (changes.length === 0) console.log(`${profile}: nothing to repair`)
