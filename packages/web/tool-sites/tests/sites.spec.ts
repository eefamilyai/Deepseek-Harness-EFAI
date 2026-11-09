/**
 * The sites service, the API clients, the local helpers, the tool, and the
 * plugin, against an in-memory Cloudflare Pages account and deSEC zone.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const dnsMock = vi.hoisted(() => ({ cname: ['dshai-demo.pages.dev'] as string[] | Error }))
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (name: string) => ({ address: name === 'ns1.desec.io' ? '1.1.1.1' : '2.2.2.2' })),
  Resolver: class {
    servers: string[] = []
    setServers(servers: string[]) { this.servers = servers }
    async resolveCname() { if (dnsMock.cname instanceof Error) throw dnsMock.cname; return dnsMock.cname }
  },
}))
import { Context } from '@deepseek-ai/cordis'
import { ApiError, assetHash, authoritativeCname, Cloudflare, contentType, Desec } from '../src/clients.ts'
import { apply, Config, createSites, inject, name as pluginName } from '../src/index.ts'
import { probe, readSiteFolder, run as runProgram, secret } from '../src/local.ts'
import { checkName, checkPath, LIMITS, NUDGE_EVERY_MS, SiteError, siteFiles, Sites, type SiteSettings } from '../src/sites.ts'
import { filesFrom, siteTool } from '../src/tool.ts'
import { fakeApis, type FakeApis } from './fake-apis.ts'

const settings: SiteSettings = { zone: 'z.example', projectPrefix: 'dshai-', ttl: 900, noindex: true }
const temps: string[] = []
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function service(api: FakeApis = fakeApis(), overrides: Partial<SiteSettings> = {}, answer = '200', step = 1000) {
  const probe = vi.fn(async () => answer)
  const sleep = vi.fn(async () => {})
  let clock = 0
  // The authoritative lookup reads the fake zone, so a record is visible as soon as it is written.
  const lookup = vi.fn(async (host: string) => {
    const record = api.rrsets.get(`${host.split('.')[0]!}/CNAME`)
    if (record === undefined) throw new Error('ENOTFOUND')
    return record.records.map(target => target.replace(/\.$/u, ''))
  })
  const desec = new Desec(api.fetch, 't', 'z.example', lookup)
  const sites = new Sites({ ...settings, ...overrides }, desec, new Cloudflare(api.fetch, 'c', api.accountId), probe, sleep, () => (clock += step))
  return { api, sites, probe, sleep, lookup }
}

const page = { 'index.html': '<h1>hi</h1>' }

describe('names, paths, and files', () => {
  it('accepts DNS-label names and refuses others', () => {
    expect(checkName('solar-system')).toBe('solar-system')
    for (const bad of ['', '-a', 'a-', 'A', 'a_b', 'a'.repeat(41), 'a.b']) expect(() => checkName(bad)).toThrow(SiteError)
    expect(() => checkName('www')).toThrow('reserved')
  })

  it('accepts relative paths and refuses escapes', () => {
    expect(checkPath('./a\\b.js')).toBe('a/b.js')
    for (const bad of ['', '/a', 'C:/a', 'a//b', 'a/../b', '.', '.git/config']) expect(() => checkPath(bad)).toThrow(SiteError)
  })

  it('decodes text and bytes, adds a robots.txt unless the site has one, and enforces limits', () => {
    const { files, bytes } = siteFiles({ ...page, 'img.png': { base64: Buffer.from('abc').toString('base64') } }, true)
    expect(Object.fromEntries(files.map(file => [file.path, Buffer.from(file.bytes).toString('utf8')]))).toEqual({
      'index.html': '<h1>hi</h1>', 'img.png': 'abc', 'robots.txt': 'User-agent: *\nDisallow: /\n',
    })
    expect(bytes).toBe(14)
    expect(Buffer.from(siteFiles({ ...page, 'robots.txt': 'own' }, true).files.find(file => file.path === 'robots.txt')!.bytes).toString()).toBe('own')
    expect(siteFiles(page, false).files.map(file => file.path)).not.toContain('robots.txt')
    expect(() => siteFiles({ 'a.html': 'x' }, true)).toThrow('index.html')
    expect(() => siteFiles({ ...page, '_worker.js': 'x' }, true)).toThrow('static hosting only')
    expect(() => siteFiles({ ...page, big: 'x'.repeat(LIMITS.fileBytes + 1) }, true)).toThrow('one file may be at most')
    const many = Object.fromEntries(Array.from({ length: LIMITS.files + 1 }, (_, i) => [`f${String(i)}.txt`, 'x']))
    expect(() => siteFiles({ ...page, ...many }, true)).toThrow('at most 1000 files')
    const heavy = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`b${String(i)}.bin`, 'x'.repeat(LIMITS.fileBytes)]))
    expect(() => siteFiles({ ...page, ...heavy }, true)).toThrow('may be at most')
  })
})

describe('publishing', () => {
  it('creates the project, deploys, then attaches the domain and points DNS, in that order', async () => {
    const { api, sites, probe } = service()
    const result = await sites.publish({ name: 'demo', title: 'Demo', files: page })
    expect(result).toMatchObject({
      name: 'demo', url: 'http://demo.z.example/', httpsReady: false, project: 'https://dshai-demo.pages.dev/', build: 'built', created: true, files: 2,
    })
    expect(result.notes.join(' ')).toMatch(/resolve everywhere.*HTTPS is not serving yet/u)
    expect(probe).not.toHaveBeenCalled()
    const project = api.projects.get('dshai-demo')!
    expect([...project.domains.keys()]).toEqual(['demo.z.example'])
    expect(project.deployments[0]!.deployment_trigger.metadata.commit_message).toBe('Demo')
    expect(Object.keys(project.deployments[0]!.manifest).toSorted()).toEqual(['/index.html', '/robots.txt'])
    expect(api.rrsets.get('demo/CNAME')).toEqual({ subname: 'demo', type: 'CNAME', ttl: 900, records: ['dshai-demo.pages.dev.'] })
    const at = (method: string, part: string): number => api.calls.findIndex(call => call.startsWith(`${method} `) && call.includes(part))
    expect(at('POST', '/pages/projects')).toBeGreaterThanOrEqual(0)
    expect(at('POST', '/pages/projects')).toBeLessThan(at('POST', '/deployments'))
    expect(at('POST', '/deployments')).toBeLessThan(at('POST', '/domains'))
    expect(at('POST', '/domains')).toBeLessThan(at('PUT', '/rrsets'))  })

  it('points the CNAME at the project name Cloudflare actually gave', async () => {
    const api = fakeApis()
    api.subdomainSuffix = '-9xy'
    const { sites } = service(api)
    const result = await sites.publish({ name: 'demo', files: page })
    expect(result.project).toBe('https://dshai-demo-9xy.pages.dev/')
    expect(api.rrsets.get('demo/CNAME')!.records).toEqual(['dshai-demo-9xy.pages.dev.'])
  })

  it('updates an existing site, reports https when it answers, and leaves the domain and DNS alone', async () => {
    const { api, sites, probe } = service()
    await sites.publish({ name: 'demo', files: page })
    api.calls.length = 0
    const result = await sites.publish({ name: 'demo', files: { 'index.html': 'v2' } })
    expect(result).toMatchObject({ url: 'https://demo.z.example/', httpsReady: true, created: false, notes: [] })
    expect(probe).toHaveBeenCalledWith('https://demo.z.example/')
    expect(api.calls.some(call => call.startsWith('PUT') && call.includes('rrsets'))).toBe(false)
    expect(api.calls.filter(call => call.includes('/pages/projects') && call.includes('/domains'))).toEqual(Array(2).fill('GET /client/v4/accounts/acct/pages/projects/dshai-demo/domains/demo.z.example'))
  })

  it('keeps a site\'s title unless a new one is given', async () => {
    const { api, sites } = service()
    const message = (): string => api.projects.get('dshai-demo')!.deployments[0]!.deployment_trigger.metadata.commit_message
    await sites.publish({ name: 'demo', files: page })
    expect(message()).toBe('Publish demo')
    await sites.publish({ name: 'demo', files: page, title: ' Named\nsite ' })
    expect(message()).toBe('Named site')
    await sites.publish({ name: 'demo', files: page })
    expect(message()).toBe('Named site')
    await sites.publish({ name: 'demo', files: page, title: ' ' })
    expect(message()).toBe('Named site')
  })

  it('attaches the domain again when an existing project lost it', async () => {
    const { api, sites } = service()
    await sites.publish({ name: 'demo', files: page })
    api.projects.get('dshai-demo')!.domains.clear()
    await sites.publish({ name: 'demo', files: page })
    expect([...api.projects.get('dshai-demo')!.domains.keys()]).toEqual(['demo.z.example'])
  })

  it('asks Cloudflare to validate a pending domain again, at most every two minutes', async () => {
    const api = fakeApis()
    const slow = service(api, {}, '200', 1000)
    await slow.sites.publish({ name: 'demo', files: page })
    const domain = api.projects.get('dshai-demo')!.domains.get('demo.z.example')!
    expect(domain.status).toBe('active')
    domain.status = 'pending'
    // Within the gap since the last retry, no new retry is made.
    await slow.sites.publish({ name: 'demo', files: page })
    expect(domain.status).toBe('pending')
    const { sites } = service(api, {}, '200', NUDGE_EVERY_MS)
    api.calls.length = 0
    await sites.publish({ name: 'demo', files: page })
    expect(api.calls).toContain('PATCH /client/v4/accounts/acct/pages/projects/dshai-demo/domains/demo.z.example')
    expect(domain.status).toBe('active')
    api.calls.length = 0
    await sites.publish({ name: 'demo', files: page })
    expect(api.calls.some(call => call.startsWith('PATCH'))).toBe(false)
  })

  it('waits for deSEC to publish a new record before deploying', async () => {
    const api = fakeApis()
    const { sites, sleep, lookup } = service(api)
    lookup.mockRejectedValueOnce(new Error('ENOTFOUND')).mockResolvedValueOnce(['someone.else'])
    await sites.publish({ name: 'demo', files: page })
    expect(lookup).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledWith(3000)
    lookup.mockClear()
    lookup.mockRejectedValue(new Error('down'))
    await sites.publish({ name: 'other', files: page })
    expect(lookup).toHaveBeenCalledTimes(20)
  })

  it('reports a failed deployment, one still running, one already done, and a publish that does not wait', async () => {
    const api = fakeApis()
    const { sites, sleep } = service(api, {}, '200', 1000)
    api.deployOutcome = 'failure'
    const failed = await sites.publish({ name: 'fresh', files: page })
    expect(failed.notes[0]).toContain('left as they were')
    expect(api.rrsets.has('fresh/CNAME')).toBe(false)
    expect([...api.projects.get('dshai-fresh')!.domains.keys()]).toEqual([])
    api.deployOutcome = 'success'
    await sites.publish({ name: 'demo', files: page })
    api.deployOutcome = 'failure'
    expect((await sites.publish({ name: 'demo', files: page })).notes[0]).toBe('The deployment failed at deploy; the domain and DNS were left as they were.')
    api.deployOutcome = 'running'
    const running = await sites.publish({ name: 'demo', files: page, waitSeconds: 5 })
    expect(running.build).toBe('building')
    expect(running.notes[0]).toMatch(/still running/u)
    expect(sleep).toHaveBeenCalledWith(2000)
    api.instant = true
    api.deployOutcome = 'success'
    expect((await sites.publish({ name: 'demo', files: page })).build).toBe('built')
    api.deployOutcome = 'failure'
    expect((await sites.publish({ name: 'demo', files: page })).build).toBe('errored')
    const quick = await sites.publish({ name: 'demo', files: page, waitSeconds: 0 })
    expect(quick).toMatchObject({ build: 'unknown', httpsReady: false })
  })

  it('keeps waiting when a polled deployment cannot be read, then gives up at the deadline', async () => {
    const api = fakeApis()
    const { sites } = service(api, {}, '200', 1000)
    api.deployOutcome = 'running'
    api.failOnce('GET', '/deployments/dep1', 404)
    const result = await sites.publish({ name: 'demo', files: page, waitSeconds: 3 })
    expect(result.build).toBe('building')
  })

  it('says why a failed deployment failed when Cloudflare names no stage', async () => {
    const api = fakeApis()
    const { sites } = service(api)
    const original = api.fetch
    api.fetch = async (url, init) => {
      const response = await original(url, init)
      if (init?.method === 'POST' && url.endsWith('/deployments')) {
        const body = await response.json() as { result: Record<string, unknown> }
        return new Response(JSON.stringify({ success: true, result: { ...body.result, latest_stage: { status: 'canceled' } } }), { status: 201 })
      }
      return response
    }
    const failing = service(api).sites
    expect((await failing.publish({ name: 'demo', files: page })).notes[0]).toBe('The deployment failed; the domain and DNS were left as they were.')
    expect(sites).toBeDefined()
  })
})

describe('listing, status, and removal', () => {
  it('lists DNS names and projects together, with titles from the latest deployment', async () => {
    const api = fakeApis()
    const { sites } = service(api)
    expect(await sites.list()).toEqual([])
    await sites.publish({ name: 'alpha', title: 'Alpha', files: page })
    await sites.publish({ name: 'beta', files: page })
    await sites.remove('beta')
    api.rrsets.set('orphan/CNAME', { subname: 'orphan', type: 'CNAME', ttl: 900, records: ['dshai-orphan.pages.dev.'] })
    api.rrsets.set('legacy/CNAME', { subname: 'legacy', type: 'CNAME', ttl: 900, records: ['octo.github.io.'] })
    api.rrsets.set('empty/CNAME', { subname: 'empty', type: 'CNAME', ttl: 900, records: [] })
    api.rrsets.set('other/A', { subname: 'other', type: 'A', ttl: 900, records: ['1.2.3.4'] })
    api.projects.set('unrelated', { ...api.projects.get('dshai-alpha')!, name: 'unrelated' })
    api.projects.set('dshai-bare', { name: 'dshai-bare', subdomain: 'dshai-bare.pages.dev', domains: new Map(), deployments: [], purged: false })
    expect(await sites.list()).toEqual([
      { name: 'alpha', url: 'https://alpha.z.example/', title: 'Alpha', dns: true, live: true, updatedAt: '2026-11-04T00:00:00Z' },
      { name: 'bare', url: 'https://bare.z.example/', title: '', dns: false, live: true },
      { name: 'orphan', url: 'https://orphan.z.example/', title: '', dns: true, live: false },
    ])
  })

  it('pages through more than fifty projects', async () => {
    const api = fakeApis()
    const { sites } = service(api)
    for (let i = 0; i < 120; i++) {
      const name = `dshai-s${String(i)}`
      api.projects.set(name, { name, subdomain: `${name}.pages.dev`, domains: new Map(), deployments: [], purged: false })
    }
    expect((await sites.list()).length).toBe(120)
  })

  it('reports every piece of a site, and of a missing one', async () => {
    const api = fakeApis()
    const { sites } = service(api, {}, '200')
    await sites.publish({ name: 'demo', files: page })
    expect(await sites.status('demo')).toEqual({
      name: 'demo', url: 'https://demo.z.example/', project: 'https://dshai-demo.pages.dev/', dns: 'dshai-demo.pages.dev.', domain: 'active',
      domainError: null, build: 'built', buildError: null, reachable: { http: '200', https: '200' },
    })
    expect(await sites.status('nothing')).toMatchObject({ project: null, dns: null, domain: null, build: null })
    api.deployOutcome = 'failure'
    await sites.publish({ name: 'demo', files: page })
    expect(await sites.status('demo')).toMatchObject({ build: 'deploy failure', buildError: 'failed at deploy' })
    api.deployOutcome = 'running'
    await sites.publish({ name: 'demo', files: page, waitSeconds: 0 })
    expect((await sites.status('demo')).build).toBe('queued idle')
    await sites.publish({ name: 'demo', files: page, waitSeconds: 3 })
    expect((await sites.status('demo')).build).toBe('build active')
  })

  it('shows why a domain does not validate', async () => {
    const api = fakeApis()
    api.domainAfterRetry = 'pending'
    const { sites } = service(api)
    await sites.publish({ name: 'demo', files: page })
    const domain = api.projects.get('dshai-demo')!.domains.get('demo.z.example')!
    domain.verification_data = { status: 'error', error_message: 'CNAME record not found' }
    expect(await sites.status('demo')).toMatchObject({ domain: 'pending', domainError: 'CNAME record not found' })
  })

  it('takes a site down DNS first, and tolerates one already gone', async () => {
    const api = fakeApis()
    const { sites } = service(api)
    await sites.publish({ name: 'demo', files: page })
    api.calls.length = 0
    expect(await sites.remove('demo')).toEqual([
      'removed the DNS name demo.z.example', 'detached the custom domain',
      'deleted the Pages project dshai-demo (publishing the name again creates it afresh)',
    ])
    expect(api.rrsets.has('demo/CNAME')).toBe(false)
    expect(api.projects.has('dshai-demo')).toBe(false)
    const order = api.calls.filter(call => call.startsWith('DELETE')).map(call => (call.includes('rrsets') ? 'dns' : call.includes('domains') ? 'domain' : 'project'))
    expect(order).toEqual(['dns', 'domain', 'project'])
    expect(await sites.remove('demo')).toEqual(['removed the DNS name demo.z.example', 'no Pages project dshai-demo'])
  })

  it('deletes a project\'s deployments when Cloudflare refuses to delete it with them', async () => {
    const api = fakeApis()
    const { sites } = service(api)
    await sites.publish({ name: 'demo', files: page })
    api.deleteNeedsPurge = true
    await sites.remove('demo')
    expect(api.projects.has('dshai-demo')).toBe(false)
    expect(api.calls.filter(call => call.startsWith('DELETE') && call.includes('/deployments/dep'))).not.toHaveLength(0)
  })
})

describe('the API clients', () => {
  it('raises an ApiError with the status, path, and body', async () => {
    const api = fakeApis()
    api.failOnce('GET', '/accounts', 401, 'bad credentials')
    const error = await new Cloudflare(api.fetch, 'c', 'acct').accounts().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).message).toBe('Cloudflare 401 on /client/v4/accounts: bad credentials')
    expect((error as ApiError).status).toBe(401)
  })

  it('treats success:false under a 200 as an error, with every message', async () => {
    const api = fakeApis()
    api.softFail = '/accounts'
    await expect(new Cloudflare(api.fetch, 'c', 'acct').accounts()).rejects.toThrow('Cloudflare 400 on /client/v4/accounts: soft failure; ')
    const bare = new Cloudflare(async () => new Response('{"success":false}', { status: 200 }), 'c', 'acct')
    await expect(bare.accounts()).rejects.toThrow('success false')
  })

  it('asks deSEC nameservers directly for a CNAME', async () => {
    dnsMock.cname = ['demo.pages.dev']
    expect(await authoritativeCname('a.z')).toEqual(['demo.pages.dev'])
    expect(await new Desec(vi.fn(), 't', 'z').visible('a.z', 'demo.pages.dev.')).toBe(true)
    dnsMock.cname = new Error('ENOTFOUND')
    await expect(authoritativeCname('a.z')).rejects.toThrow('ENOTFOUND')
    expect(await new Desec(vi.fn(), 't', 'z').visible('a.z', 'demo.pages.dev.')).toBe(false)
    dnsMock.cname = ['dshai-demo.pages.dev']
  })

  it('refuses an empty answer where a body is needed, and reads empty listings as none', async () => {
    const empty = new Cloudflare(async () => new Response('', { status: 200 }), 'c', 'acct')
    await expect(empty.createProject('p')).rejects.toThrow('Cloudflare answered /pages/projects with an empty body')
    await expect(empty.addDomain('p', 'd')).rejects.toThrow('empty body')
    await expect(empty.deploy('p', [{ path: 'index.html', bytes: new Uint8Array() }], 'm')).rejects.toThrow('upload-token')
    expect(await empty.accounts()).toEqual([])
    expect(await empty.projects()).toEqual([])
    expect(await empty.deployments('p')).toEqual([])
    expect(await empty.project('p')).toBeNull()
    expect(await empty.domain('p', 'd')).toBeNull()
    expect(await empty.retryDomain('p', 'd')).toBeNull()
    expect(await empty.deployment('p', 'x')).toBeNull()
    const desec = new Desec(async () => new Response('', { status: 200 }), 't', 'z')
    expect(await desec.list()).toEqual([])
  })

  it('does not hide a failure that is not an API answer when deleting a project', async () => {
    const down = new Cloudflare(async () => { throw new TypeError('fetch failed') }, 'c', 'acct')
    await expect(down.deleteProject('p')).rejects.toThrow('fetch failed')
  })

  it('hashes assets the way Wrangler does, and types them by extension', () => {
    expect(assetHash('', '')).toBe('af1349b9f5f9a1a6a0404dea36dcc949')
    expect(assetHash('AAA=', 'a/b.PNG')).toBe(assetHash('AAA=', 'c.png'))
    expect(assetHash('AAA=', 'x.png')).not.toBe(assetHash('AAA=', 'x.jpg'))
    expect(assetHash('AAA=', '.hidden')).toBe(assetHash('AAA=', 'other'))
    expect(contentType('i.HTML')).toBe('text/html; charset=utf-8')
    expect(contentType('dir/m.wasm')).toBe('application/wasm')
    expect(contentType('blob')).toBe('application/octet-stream')
    expect(contentType('x.unknown')).toBe('application/octet-stream')
  })

  it('copes with answers that leave out optional fields', async () => {
    const answers: Record<string, unknown> = {
      '/pages/projects?page=1': { success: true, result: [{ name: 'a', subdomain: 'a.pages.dev' }] },
      '/pages/projects?page=2': { success: true, result: [] },
      '/upload-token': { success: true, result: { jwt: 'j' } },
      '/deployments': { success: true, result: { id: 'd' } },
    }
    const lenient = new Cloudflare(async (url) => {
      const hit = Object.keys(answers).find(key => url.includes(key))
      return new Response(JSON.stringify(hit === undefined ? { success: true } : answers[hit]), { status: 200 })
    }, 'c', 'acct')
    expect((await lenient.projects()).map(project => project.name)).toEqual(['a'])
    expect((await lenient.deploy('p', [{ path: 'index.html', bytes: Buffer.from('x') }], 'm')).id).toBe('d')
  })
  it('uploads each distinct asset once, in batches, and sends Pages config files beside the manifest', async () => {
    const api = fakeApis()
    const cloudflare = new Cloudflare(api.fetch, 'c', 'acct')
    await cloudflare.createProject('p')
    const files = Array.from({ length: 120 }, (_, i) => ({ path: `f${String(i)}.txt`, bytes: Buffer.from(`file ${String(i)}`) }))
    files.push({ path: 'same.txt', bytes: Buffer.from('file 0') }, { path: '_headers', bytes: Buffer.from('/*\n  X-Test: 1\n') })
    const deployment = await cloudflare.deploy('p', files, 'm')
    expect(api.calls.filter(call => call.endsWith('/assets/upload'))).toHaveLength(3)
    expect(api.assets.size).toBe(120)
    const stored = api.projects.get('p')!.deployments[0]!
    expect(stored.id).toBe(deployment.id)
    expect(Object.keys(stored.manifest)).toHaveLength(121)
    expect(stored.manifest['/same.txt']).toBe(stored.manifest['/f0.txt'])
    expect(stored.extra).toEqual(['_headers'])
    // A second deploy finds everything already stored and uploads nothing.
    api.calls.length = 0
    await cloudflare.deploy('p', files, 'm')
    expect(api.calls.filter(call => call.endsWith('/assets/upload'))).toHaveLength(0)
  })

  it('splits uploads that would exceed the request size', async () => {
    const api = fakeApis()
    const cloudflare = new Cloudflare(api.fetch, 'c', 'acct')
    await cloudflare.createProject('p')
    const big = (fill: number) => ({ path: `big${String(fill)}.bin`, bytes: Buffer.alloc(8 * 1024 * 1024, fill) })
    await cloudflare.deploy('p', [big(1), big(2), { path: 'small.txt', bytes: Buffer.from('s') }], 'm')
    expect(api.calls.filter(call => call.endsWith('/assets/upload'))).toHaveLength(2)
    expect(api.assets.size).toBe(3)
  })
})

describe('local helpers', () => {
  it('reads a secret from the environment, then the Windows user environment', async () => {
    const run = vi.fn(async () => '\r\nHKEY_CURRENT_USER\\Environment\r\n    TOKEN    REG_SZ    abc123\r\n')
    expect(await secret('TOKEN', { TOKEN: ' env ' }, run, 'win32')).toBe('env')
    expect(await secret('TOKEN', {}, run, 'win32')).toBe('abc123')
    expect(await secret('TOKEN', { TOKEN: '' }, run, 'linux')).toBeUndefined()
    expect(await secret('TOKEN', {}, vi.fn(async () => 'nothing'), 'win32')).toBeUndefined()
    expect(await secret('TOKEN', {}, vi.fn(async () => { throw new Error('absent') }), 'win32')).toBeUndefined()
  })

  it('runs a program and answers its trimmed output, or rejects', async () => {
    expect(await runProgram(process.execPath, ['-e', 'console.log("  out  ")'])).toBe('out')
    await expect(runProgram(process.execPath, ['-e', 'process.exit(3)'])).rejects.toThrow()
  })

  it('reads a site folder, skipping .git and node_modules, with binary files as base64', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-'))
    temps.push(dir)
    mkdirSync(join(dir, 'assets'))
    mkdirSync(join(dir, '.git'))
    mkdirSync(join(dir, 'node_modules'))
    writeFileSync(join(dir, 'index.html'), '<h1>x</h1>')
    writeFileSync(join(dir, 'assets', 'logo.png'), Buffer.from([1, 2, 3]))
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref')
    writeFileSync(join(dir, 'node_modules', 'm.js'), 'x')
    // A junction is neither a plain file nor a folder entry, so it is skipped.
    symlinkSync(join(dir, 'assets'), join(dir, 'linked'), 'junction')
    expect(await readSiteFolder(dir)).toEqual({ 'index.html': '<h1>x</h1>', 'assets/logo.png': { base64: 'AQID' } })
    await expect(readSiteFolder(join(dir, 'index.html'))).rejects.toThrow('is not a folder')
    await expect(readSiteFolder(join(dir, 'missing'))).rejects.toThrow('is not a folder')
  })

  it('refuses a folder with too many files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-'))
    temps.push(dir)
    for (let i = 0; i <= LIMITS.files; i++) writeFileSync(join(dir, `f${String(i)}.txt`), 'x')
    await expect(readSiteFolder(dir)).rejects.toThrow('more than 1000 files')
  })

  it('describes what a URL answers', async () => {
    const real = globalThis.fetch
    try {
      globalThis.fetch = vi.fn(async () => new Response('ok', { status: 200 }))
      expect(await probe('https://a')).toBe('200')
      globalThis.fetch = vi.fn(async () => new Response(null, { status: 301, headers: { location: 'https://b' } }))
      expect(await probe('http://a')).toBe('301 → https://b')
      globalThis.fetch = vi.fn(async () => new Response(null, { status: 302 }))
      expect(await probe('http://a')).toBe('302 → ?')
      globalThis.fetch = vi.fn(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) })
      expect(await probe('http://a')).toMatch(/^no answer \(ENOTFOUND: this computer's DNS cache/u)
      globalThis.fetch = vi.fn(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { message: 'cert' } }) })
      expect(await probe('http://a')).toBe('no answer (cert)')
      globalThis.fetch = vi.fn(async () => { throw new Error('timeout') })
      expect(await probe('http://a')).toBe('no answer (timeout)')
      globalThis.fetch = vi.fn(async () => { throw 'odd' })
      expect(await probe('http://a')).toBe('no answer (odd)')
    } finally {
      globalThis.fetch = real
    }
  })
})

describe('the site tool', () => {
  async function run(args: Record<string, unknown>, api = fakeApis(), readFolder = vi.fn(async () => page), answer = '200') {
    const { sites } = service(api, {}, answer, 1000)
    const tool = siteTool({ sites: async () => sites, readFolder, zone: 'z.example' })
    const exec: never = { signal: new AbortController().signal } as never
    const value = await tool.execute(args, exec) as { text: string; url?: string }
    return { value, api, readFolder, tool }
  }

  it('describes itself and maps inline files', () => {
    const tool = siteTool({ sites: vi.fn(), readFolder: vi.fn(), zone: 'z.example' })
    expect(tool.name).toBe('site')
    expect(tool.description).toContain('https://<name>.z.example')
    expect(tool.description).toContain('Cloudflare Pages')
    const shown: never = { text: 'shown' } as never
    expect(tool.output?.render?.({}, shown)).toEqual([{ type: 'text', text: 'shown' }])
    expect(filesFrom([{ path: 'a.html', content: 'x' }, { path: 'b.png', content: 'AA==', base64: true }])).toEqual({ 'a.html': 'x', 'b.png': { base64: 'AA==' } })
  })

  it('publishes inline files and folders, and lists, checks, and removes', async () => {
    const api = fakeApis()
    const created = await run({ action: 'publish', name: 'demo', title: 'T', wait_seconds: 5, files: [{ path: 'index.html', content: '<p>x</p>' }] }, api)
    expect(created.value.url).toBe('http://demo.z.example/')
    expect(created.value.text.split('\n').slice(0, 2)).toEqual([
      'Created http://demo.z.example/ (2 files, 8 bytes; deployment built).', 'Project: https://dshai-demo.pages.dev/',
    ])
    const folder = await run({ action: 'publish', name: 'demo', dir: 'C:\\site' }, api)
    expect(folder.readFolder).toHaveBeenCalledWith('C:\\site')
    expect(folder.value.text).toMatch(/^Updated https:/u)
    expect((await run({ action: 'list' }, api)).value.text).toBe('- demo: https://demo.z.example/ — T')
    expect((await run({ action: 'status', name: 'demo' }, api)).value.text).toContain('- answers: http 200; https 200')
    expect((await run({ action: 'remove', name: 'demo' }, api)).value.text).toContain('- removed the DNS name demo.z.example')
    expect((await run({ action: 'list' }, api)).value.text).toBe('No sites yet.')
  })

  it('shows sites without a DNS name, missing pieces, a failed deployment, and an empty list', async () => {
    const api = fakeApis()
    expect((await run({ action: 'list' }, api)).value.text).toBe('No sites yet.')
    await run({ action: 'publish', name: 'demo', files: [{ path: 'index.html', content: 'x' }] }, api)
    api.rrsets.clear()
    expect((await run({ action: 'list' }, api)).value.text).toBe('- demo: https://demo.z.example/ (no DNS name)')
    api.rrsets.set('gone/CNAME', { subname: 'gone', type: 'CNAME', ttl: 900, records: ['dshai-gone.pages.dev.'] })
    expect((await run({ action: 'list' }, api)).value.text).toContain('- gone: https://gone.z.example/ (taken down)')
    const missing = (await run({ action: 'status', name: 'ghost' }, api)).value.text
    expect(missing).toContain('- project: none')
    expect(missing).toContain('- DNS: no record')
    expect(missing).toContain('- custom domain: not attached')
    expect(missing).toContain('- latest deployment: none')
    api.deployOutcome = 'failure'
    await run({ action: 'publish', name: 'demo', files: [{ path: 'index.html', content: 'x' }] }, api)
    api.projects.get('dshai-demo')!.domains.get('demo.z.example')!.verification_data = { status: 'error', error_message: 'no CNAME' }
    api.projects.get('dshai-demo')!.domains.get('demo.z.example')!.status = 'pending'
    api.domainAfterRetry = 'pending'
    const text = (await run({ action: 'status', name: 'demo' }, api)).value.text
    expect(text).toContain('- latest deployment: deploy failure (failed at deploy)')
    expect(text).toContain('(no CNAME)')
    // Readiness is what a request answered, not the domain state.
    expect(text).toMatch(/custom domain: pending[^\n]*— (served|NOT served)/u)
  })

  it('sweeps every site for HTTPS and reports what each host actually serves', async () => {
    const api = fakeApis()
    await run({ action: 'publish', name: 'ready', files: [{ path: 'index.html', content: 'x' }] }, api)
    await run({ action: 'publish', name: 'stuck', files: [{ path: 'index.html', content: 'x' }] }, api)
    const stuck = api.projects.get('dshai-stuck')!.domains.get('stuck.z.example')!
    stuck.status = 'pending'
    stuck.verification_data = { status: 'error', error_message: 'CNAME not found' }
    api.domainAfterRetry = 'pending'
    await run({ action: 'publish', name: 'bare', files: [{ path: 'index.html', content: 'x' }] }, api)
    api.projects.get('dshai-bare')!.domains.clear()
    const sweep = await run({ action: 'secure' }, api)
    expect(sweep.value.text).toContain('HTTPS repair across 3 site(s)')
    expect(sweep.value.text).toContain('bare: bare.z.example — domain not attached; serves https now')
    expect(sweep.value.text).toContain('ready: ready.z.example — domain active; serves https now')
    expect(sweep.value.text).toContain('stuck: stuck.z.example — domain pending (CNAME not found); serves https now')
    expect(api.calls.some(call => call.startsWith('PATCH') && call.includes('dshai-stuck'))).toBe(true)
    const single = await run({ action: 'secure', name: 'ready' }, api)
    expect(single.value.text).toContain('across 1 site(s)')
    expect(single.value.text).not.toContain('stuck.z.example')
    expect((await run({ action: 'secure' }, fakeApis())).value.text).toBe('No live sites to secure.')
  })

  it('says when sites are still waiting for HTTPS', async () => {
    const api = fakeApis()
    await run({ action: 'publish', name: 'demo', files: [{ path: 'index.html', content: 'x' }] }, api)
    const waiting = await run({ action: 'secure' }, api, undefined, 'no answer')
    expect(waiting.value.text).toContain('1 still waiting (Cloudflare has to validate the domain and issue the certificate)')
    expect(waiting.value.text).toContain('NOT serving https for this host yet')
    expect((await run({ action: 'status', name: 'demo' }, api, undefined, 'no answer')).value.text).toContain('NOT served over https yet')
  })

  it('refuses incomplete requests', async () => {
    await expect(run({ action: 'status' })).rejects.toThrow('site status needs a name')
    await expect(run({ action: 'remove', name: '' })).rejects.toThrow('needs a name')
    await expect(run({ action: 'publish', name: 'x' })).rejects.toThrow('needs files or dir')
    await expect(run({ action: 'publish', name: 'x', dir: 'rel' })).rejects.toThrow('absolute')
    await expect(run({ action: 'publish', name: 'x', dir: 'C:\\a', files: [] })).rejects.toThrow('not both')
  })
})

describe('the plugin', () => {
  const environment = (api: FakeApis, env: NodeJS.ProcessEnv) => ({ env, platform: 'linux' as const, fetch: api.fetch, run: vi.fn(async () => '') })
  const config = Config({} as Config)

  it('reads its defaults', () => {
    expect(pluginName).toBe('tool-sites')
    expect(inject).toEqual(['tools'])
    expect(config).toEqual({
      zone: 'dshai.reggilion.com', tokenEnv: 'DESEC_TOKEN', cloudflareTokenEnv: 'CLOUDFLARE_PAGES_TOKEN', accountId: '',
      projectPrefix: 'dshai-', ttl: 900, noindex: true,
    })
  })

  it('builds the service from stored credentials, and names a missing one', async () => {
    const api = fakeApis()
    await expect(createSites(config, environment(api, {}))).rejects.toThrow('DESEC_TOKEN')
    await expect(createSites(config, environment(api, { DESEC_TOKEN: 'd' }))).rejects.toThrow('CLOUDFLARE_PAGES_TOKEN')
    const sites = await createSites(config, environment(api, { DESEC_TOKEN: 'd', CLOUDFLARE_PAGES_TOKEN: 'c' }))
    expect(sites.host('a')).toBe('a.dshai.reggilion.com')
  })

  it('finds the account from the setting, the environment, or the token\'s only account', async () => {
    const api = fakeApis('from-token')
    const env = { DESEC_TOKEN: 'd', CLOUDFLARE_PAGES_TOKEN: 'c' }
    const created = async (cfg: typeof config, extra: NodeJS.ProcessEnv): Promise<string[]> => {
      api.projects.clear()
      const sites = await createSites(cfg, environment(api, { ...env, ...extra }))
      api.calls.length = 0
      await sites.publish({ name: 'demo', files: page, waitSeconds: 0 })
      return api.calls.filter(call => call.startsWith('POST') && call.endsWith('/pages/projects'))
    }
    const expected = ['POST /client/v4/accounts/from-token/pages/projects']
    expect(await created(config, {})).toEqual(expected)
    expect(await created(config, { CLOUDFLARE_ACCOUNT_ID: 'from-token' })).toEqual(expected)
    expect(await created(Object.assign(Config({} as Config), { accountId: 'from-token' }), {})).toEqual(expected)
    api.accounts = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
    await expect(createSites(config, environment(api, env))).rejects.toThrow('ambiguous (2 visible')
    api.accounts = []
    await expect(createSites(config, environment(api, env))).rejects.toThrow('ambiguous (0 visible')
  })

  it('waits between deployment checks with a real timer', async () => {
    vi.useFakeTimers()
    try {
      const api = fakeApis()
      api.deployOutcome = 'running'
      const sites = await createSites(config, environment(api, { DESEC_TOKEN: 'd', CLOUDFLARE_PAGES_TOKEN: 'c', CLOUDFLARE_ACCOUNT_ID: 'acct' }))
      const pending = sites.publish({ name: 'demo', files: page, waitSeconds: 1 })
      await vi.advanceTimersByTimeAsync(20_000)
      expect((await pending).build).toBe('building')
    } finally {
      vi.useRealTimers()
    }
  })

  it('registers the tool and retries credentials after a failure', async () => {
    const ctx = new Context()
    const registered: { execute: (args: unknown, exec: unknown) => Promise<unknown> }[] = []
    ctx.provide('tools', { register: (tool: never) => { registered.push(tool); return () => {} } })
    const saved = { ...process.env }
    try {
      delete process.env.DESEC_TOKEN
      const options: typeof config = Object.assign(Config({} as Config), { tokenEnv: 'DSH_TEST_NO_SUCH_TOKEN' })
      await ctx.plugin({ name: 'sites', inject: ['tools'], apply: (scope: Context) => { apply(scope, options) } })
      expect(registered).toHaveLength(1)
      await expect(registered[0]!.execute({ action: 'list' }, {})).rejects.toThrow('DSH_TEST_NO_SUCH_TOKEN')
      await expect(registered[0]!.execute({ action: 'list' }, {})).rejects.toThrow('DSH_TEST_NO_SUCH_TOKEN')
      process.env.DSH_TEST_NO_SUCH_TOKEN = 'd'
      process.env.CLOUDFLARE_PAGES_TOKEN = 'c'
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acct'
      const realFetch = globalThis.fetch
      const api = fakeApis()
      globalThis.fetch = api.fetch as typeof fetch
      try {
        expect(await registered[0]!.execute({ action: 'list' }, {})).toEqual({ text: 'No sites yet.' })
        expect(await registered[0]!.execute({ action: 'list' }, {})).toEqual({ text: 'No sites yet.' })
      } finally {
        globalThis.fetch = realFetch
      }
    } finally {
      process.env = saved
      await ctx.fiber.dispose()
    }
  })
})
