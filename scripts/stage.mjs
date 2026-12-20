#!/usr/bin/env node
/**
 * Stage the built plugins as ONE installable bundle package, `dsh-efai`.
 *
 *   node scripts/stage.mjs [--upstream <dir>] [--out <dir>] [--version <x.y.z>]
 *
 * Layout of `<out>` (a linked profile dependency, so it keeps its own `node_modules`):
 *
 *   package.json              dsh.bundle.patch = the two patch layers, engines.dsh = the supported DSH range
 *   cordis.base.patch.yml     rows of packages/bundle/efai-base
 *   cordis.web.patch.yml      rows of packages/bundle/efai-web
 *   node_modules/<third-party deps>      installed with npm, production only
 *   node_modules/@deepseek-ai/dsh-<plugin>   each plugin: package.json + the files it publishes
 *   python/kiln               the Python sidecar both Kiln packages find four directories above their `lib/`
 *
 * Every `@deepseek-ai/*` dependency that is not one of these plugins is rewritten to a peer
 * dependency, because the running DeepSeek Harness must keep supplying its own single instance of
 * cordis, schemastery and the capability seams (see docs/user/develop/basic/publish.md, "Install
 * into a profile").
 */
import { cpSync, existsSync, globSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { builtinModules } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)))
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : fallback
}
const UPSTREAM = resolve(option('--upstream', join(HERE, '.upstream')))
const OUT = resolve(option('--out', join(HERE, 'dist', 'dsh-efai')))
const VERSION = option('--version', JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).version)
const BUNDLES = new Set(['bundle/efai-base', 'bundle/efai-web'])
const BUILTINS = new Set(builtinModules)

/** Plugin packages: `{ dir, name, manifest }` for every `packages/<group>/<pkg>`. */
function plugins() {
  const found = []
  for (const group of readdirSync(join(HERE, 'packages'), { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    for (const pkg of readdirSync(join(HERE, 'packages', group.name), { withFileTypes: true })) {
      const dir = join(HERE, 'packages', group.name, pkg.name)
      if (!pkg.isDirectory() || !existsSync(join(dir, 'package.json'))) continue
      found.push({ id: `${group.name}/${pkg.name}`, dir, built: join(UPSTREAM, 'packages', group.name, pkg.name), manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) })
    }
  }
  return found
}

const all = plugins()
const runtime = all.filter(plugin => !BUNDLES.has(plugin.id))
const own = new Set(all.map(plugin => plugin.manifest.name))

rmSync(OUT, { recursive: true, force: true })
mkdirSync(join(OUT, 'node_modules'), { recursive: true })

// Third-party dependencies first: `npm install` prunes anything it does not know.
const thirdParty = {}
for (const { manifest } of runtime) {
  for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
    if (own.has(name) || name.startsWith('@deepseek-ai/')) continue
    if (/^(workspace|catalog|link|file):/.test(range)) throw new Error(`stage: ${manifest.name} depends on ${name}@${range}, which cannot be installed`)
    thirdParty[name] = range
  }
}

const bundle = {
  name: 'dsh-efai',
  version: VERSION,
  description: 'EFAI plugins for DeepSeek Harness: Python kernel, Kiln providers, memory, browser, sites and client polish',
  private: true,
  type: 'module',
  license: 'MIT',
  engines: { dsh: JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).engines.dsh },
  dependencies: thirdParty,
  dsh: { bundle: { patch: ['./cordis.base.patch.yml', './cordis.web.patch.yml'] } },
}
writeFileSync(join(OUT, 'package.json'), `${JSON.stringify(bundle, null, 2)}\n`)
const npm = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], { cwd: OUT, stdio: 'inherit', shell: process.platform === 'win32' })
if (npm.status !== 0) throw new Error('stage: npm install of third-party dependencies failed')

const problems = []
const stagedPackages = []
const SKIP = /(\.d\.ts|\.d\.ts\.map|\.js\.map|\.tsbuildinfo)$/
for (const plugin of runtime) {
  const { manifest } = plugin
  const target = join(OUT, 'node_modules', manifest.name)
  mkdirSync(target, { recursive: true })
  const patterns = [...(manifest.files ?? []), 'locale/**', 'README.md']
  let copied = 0
  for (const pattern of patterns) {
    for (const match of globSync(pattern, { cwd: plugin.built })) {
      const from = join(plugin.built, match)
      if (!statSync(from).isFile() || SKIP.test(match)) continue
      mkdirSync(dirname(join(target, match)), { recursive: true })
      cpSync(from, join(target, match))
      copied += 1
    }
  }
  const missing = (manifest.exports ?? {})['.']
  const entry = typeof missing === 'string' ? missing : missing?.default
  if (entry !== undefined && !existsSync(join(target, entry))) throw new Error(`stage: ${manifest.name} has no ${entry}; run the plugins build first`)
  const peers = { ...(manifest.peerDependencies ?? {}) }
  const dependencies = {}
  for (const section of ['dependencies', 'devDependencies']) {
    for (const [name, range] of Object.entries(manifest[section] ?? {})) {
      if (own.has(name)) continue
      if (name.startsWith('@deepseek-ai/')) peers[name] = '*'
      else if (section === 'dependencies') dependencies[name] = range
    }
  }
  const staged = {
    name: manifest.name,
    version: manifest.version,
    type: manifest.type,
    main: manifest.main,
    exports: manifest.exports,
    dsh: manifest.dsh,
    dependencies,
    peerDependencies: Object.fromEntries(Object.entries(peers).filter(([name]) => !own.has(name))),
    license: manifest.license,
  }
  for (const key of Object.keys(staged)) if (staged[key] === undefined) delete staged[key]
  writeFileSync(join(target, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`)
  const unresolved = undeclaredImports(target, new Set([manifest.name, ...own, ...Object.keys(staged.dependencies ?? {}), ...Object.keys(staged.peerDependencies ?? {})]))
  if (unresolved.length > 0) problems.push(`  ${manifest.name}: ${unresolved.join(', ')}`)
  stagedPackages.push(manifest.name)
  console.log(`stage: ${manifest.name} (${copied} files)`)
}

/**
 * List bare specifiers a staged package's Node-side code imports without declaring them. The browser
 * bundle (`client.js`) resolves its imports against the web client's module table, not Node, so it is skipped.
 * @param {string} root - Staged package directory.
 * @param {Set<string>} allowed - Names the package may import.
 * @returns {string[]} Undeclared package names.
 */
function undeclaredImports(root, allowed) {
  const found = new Set()
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"'./][^"']*)["']/g
  for (const file of globSync('**/*.{js,mjs,cjs}', { cwd: root })) {
    if (/(^|[\\/])client([\\/]|\.js$)/.test(file) || file.includes('node_modules')) continue
    for (const match of readFileSync(join(root, file), 'utf8').matchAll(pattern)) {
      const specifier = match[1]
      if (specifier.startsWith('node:')) continue
      const parts = specifier.split('/')
      const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
      if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name)) continue
      if (BUILTINS.has(name) || allowed.has(name)) continue
      found.add(name)
    }
  }
  return [...found]
}

mkdirSync(join(OUT, 'tools'), { recursive: true })
cpSync(join(HERE, 'scripts', 'repair-profile.mjs'), join(OUT, 'tools', 'repair-profile.mjs'))

// Plain-JavaScript bundles under `plugins/` are separate bundles: each keeps its own `dsh.bundle` layer and
// is installed into the profile as its own entry (so it can be removed on its own).
const extraBundles = []
const pluginsRoot = join(HERE, 'plugins')
if (existsSync(pluginsRoot)) {
  for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const from = join(pluginsRoot, entry.name)
    const to = join(OUT, 'plugins', entry.name)
    cpSync(from, to, { recursive: true, filter: source => !/[\\/](node_modules|test)([\\/]|$)/.test(relative(from, source)) })
    const manifest = JSON.parse(readFileSync(join(to, 'package.json'), 'utf8'))
    const unresolved = undeclaredImports(to, new Set([manifest.name, ...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})]))
    if (unresolved.length > 0) problems.push(`  ${manifest.name}: ${unresolved.join(', ')}`)
    extraBundles.push({ name: manifest.name, path: `plugins/${entry.name}` })
    console.log(`stage: bundle ${manifest.name}`)
  }
}
writeFileSync(join(OUT, 'bundles.json'), `${JSON.stringify(extraBundles, null, 2)}\n`)

if (problems.length > 0) {
  throw new Error(`stage: Node-side code imports packages its manifest does not declare (add a peerDependency for a harness package, a dependency for a third-party one):\n${problems.join('\n')}`)
}

// Rows resolve their package name from the profile that owns them, not from this bundle, so install.ps1
// links every plugin into the profile as well; this list names them.
writeFileSync(join(OUT, 'plugins.json'), `${JSON.stringify(stagedPackages.map(name => ({ name, path: `node_modules/${name}` })), null, 2)}\n`)

for (const [source, name] of [['efai-base', 'cordis.base.patch.yml'], ['efai-web', 'cordis.web.patch.yml']]) {
  cpSync(join(HERE, 'packages', 'bundle', source, 'cordis.patch.yml'), join(OUT, name))
}

const kiln = join(HERE, 'python', 'kiln')
if (existsSync(kiln)) {
  cpSync(kiln, join(OUT, 'python', 'kiln'), {
    recursive: true,
    filter: source => !/[\\/](\.venv|__pycache__|\.pytest_cache|node_modules|subkernels\.json)([\\/]|$)/.test(relative(kiln, source)),
  })
}
console.log(`stage: ${relative(HERE, OUT)} ready (${runtime.length} plugins, version ${VERSION})`)
