#!/usr/bin/env node
/**
 * Lay this repository's plugin packages over a clean upstream checkout so they
 * build against upstream's own tooling.
 *
 *   node scripts/overlay.mjs [--upstream <dir>]
 *
 * 1. Mirrors `packages/**` into `<upstream>/packages/**`.
 * 2. Writes one tsconfig path alias per plugin into `<upstream>/tsconfig.base.json`
 *    (upstream's generator only maps packages named `@deepseek-ai/dsh-<directory>`).
 * 3. Runs upstream's `scripts/gen-tsconfig-paths.ts` so the rest of the file stays valid.
 *
 * The upstream checkout is a build input, never committed: `scripts/build.ps1` clones
 * the tag named in `UPSTREAM`.
 */
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)))
const args = process.argv.slice(2)
const flag = args.indexOf('--upstream')
const UPSTREAM = resolve(flag >= 0 ? args[flag + 1] : join(HERE, '.upstream'))
if (!existsSync(join(UPSTREAM, 'tsconfig.base.json'))) {
  console.error(`overlay: ${UPSTREAM} is not an upstream checkout (no tsconfig.base.json)`)
  process.exit(1)
}

/** Every `packages/<group>/<pkg>` directory of this repository. */
function pluginDirs() {
  const found = []
  const root = join(HERE, 'packages')
  for (const group of readdirSync(root, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    for (const pkg of readdirSync(join(root, group.name), { withFileTypes: true })) {
      if (pkg.isDirectory() && existsSync(join(root, group.name, pkg.name, 'package.json'))) {
        found.push({ group: group.name, pkg: pkg.name })
      }
    }
  }
  return found
}

const dirs = pluginDirs()
for (const { group, pkg } of dirs) {
  cpSync(join(HERE, 'packages', group, pkg), join(UPSTREAM, 'packages', group, pkg), {
    recursive: true,
    force: true,
    filter: (source) => !/[\\/](node_modules|lib)([\\/]|$)/.test(source.slice(HERE.length)),
  })
}
console.log(`overlay: mirrored ${dirs.length} plugin packages into ${UPSTREAM}`)
if (args.includes('--copy-only')) process.exit(0)

const BEGIN = '      // BEGIN generated package aliases — pnpm run gen-tsconfig-paths'
const HEAD = '      // EFAI-PLUGINS: aliases for the plugin packages'
const TAIL = '      // EFAI-PLUGINS end'
const config = join(UPSTREAM, 'tsconfig.base.json')
let text = readFileSync(config, 'utf8')
text = text.replace(new RegExp(`^ {6}// EFAI-PLUGINS: aliases[\\s\\S]*?^ {6}// EFAI-PLUGINS end\\n`, 'm'), '')
const lines = [HEAD]
for (const { group, pkg } of dirs) {
  const manifest = JSON.parse(readFileSync(join(HERE, 'packages', group, pkg, 'package.json'), 'utf8'))
  const start = lines.length
  // Map every public subpath whose declaration file is compiled from `src/` (`./lib/types/<x>.d.ts`
  // comes from `src/<x>.ts`). Generated Typert subpaths resolve through `lib/` and are skipped.
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    const types = typeof target === 'string' ? target : target?.types
    const match = typeof types === 'string' ? /^\.\/lib\/types\/(.+)\.d\.ts$/.exec(types) : null
    if (match === null || match === undefined) continue
    const base = `packages/${group}/${pkg}/src/${match[1]}`
    const source = ['.ts', '.tsx'].map(ext => `${base}${ext}`).find(file => existsSync(join(HERE, file)))
    if (source === undefined) continue
    const specifier = subpath === '.' ? manifest.name : `${manifest.name}/${subpath.slice(2)}`
    lines.push(`      ${JSON.stringify(specifier)}: [${JSON.stringify(`./${source}`)}],`)
  }
  // The generator requires every package to be mapped by its bare name.
  if (!lines.slice(start).some(line => line.startsWith(`      ${JSON.stringify(manifest.name)}:`))) {
    lines.push(`      ${JSON.stringify(manifest.name)}: [${JSON.stringify(`./packages/${group}/${pkg}/src`)}],`)
  }
}
lines.push(TAIL, '')
const at = text.indexOf(BEGIN)
if (at < 0) {
  console.error('overlay: tsconfig.base.json lost its generated-region marker')
  process.exit(1)
}
writeFileSync(config, `${text.slice(0, at)}${lines.join('\n')}${text.slice(at)}`)

/**
 * Register every plugin in the root solution configs (`tsconfig.host.json` / `tsconfig.client.json`)
 * so upstream's build gates compile and bundle them with the rest of the workspace.
 * A package with face-specific leaf configs is registered through each leaf; any other package goes
 * to the client solution when its manifest declares `dsh.client`, otherwise to the host solution.
 */
function registerSolution(file, face) {
  const path = join(UPSTREAM, file)
  let source = readFileSync(path, 'utf8')
  source = source.replace(/^ {4}\/\/ EFAI-PLUGINS:[\s\S]*?^ {4}\/\/ EFAI-PLUGINS end\n/m, '')
  const entries = []
  for (const { group, pkg } of dirs) {
    const rel = `./packages/${group}/${pkg}`
    const root = join(HERE, 'packages', group, pkg)
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const leaf = existsSync(join(root, `tsconfig.${face}.json`))
    const split = existsSync(join(root, 'tsconfig.host.json')) || existsSync(join(root, 'tsconfig.client.json'))
    if (leaf) entries.push(`${rel}/tsconfig.${face}.json`)
    else if (!split) {
      const client = manifest.dsh?.client !== undefined
      if ((face === 'client') === client) entries.push(rel)
    }
  }
  const end = source.lastIndexOf('\n  ]')
  let head = source.slice(0, end).replace(/\s+$/, '')
  if (!head.endsWith(',')) head += ','
  const block = [
    '    // EFAI-PLUGINS: the plugin packages of this repository',
    ...entries.map((entry, index) => `    { "path": ${JSON.stringify(entry)} }${index < entries.length - 1 ? ',' : ''}`),
    '    // EFAI-PLUGINS end',
  ]
  writeFileSync(path, `${head}\n${block.join('\n')}${source.slice(end)}`)
  console.log(`overlay: ${file} +${entries.length} references`)
}
registerSolution('tsconfig.host.json', 'host')
registerSolution('tsconfig.client.json', 'client')

const generated = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/gen-tsconfig-paths.ts'], {
  cwd: UPSTREAM,
  stdio: 'inherit',
})
process.exit(generated.status ?? 1)
