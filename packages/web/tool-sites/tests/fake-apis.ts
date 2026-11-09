/**
 * An in-memory deSEC zone and Cloudflare Pages account behind one `fetch`, so
 * the sites service runs end to end without a network.
 */
import type { Fetch } from '../src/clients.ts'

interface FakeDeployment {
  id: string
  url: string
  created_on: string
  latest_stage: { name: string; status: string }
  deployment_trigger: { metadata: { commit_message: string } }
  manifest: Record<string, string>
  extra: string[]
}

interface FakeDomain { name: string; status: string; verification_data?: { status: string; error_message?: string } }

interface FakeProject {
  name: string
  subdomain: string
  domains: Map<string, FakeDomain>
  deployments: FakeDeployment[]
  /** Deployments a project may hold before Cloudflare refuses to delete it. */
  purged: boolean
}

/** The fake's knobs and records. */
export interface FakeApis {
  fetch: Fetch
  accountId: string
  projects: Map<string, FakeProject>
  rrsets: Map<string, { subname: string; type: string; ttl: number; records: string[] }>
  assets: Map<string, { base64: string; contentType: string }>
  calls: string[]
  /** Answer the next request to a path (substring) with this status. */
  failOnce: (method: string, pathPart: string, status: number, body?: string) => void
  /** How a new deployment ends: success, failure, or left running. */
  deployOutcome: 'success' | 'failure' | 'running'
  /** Whether the create call already reports the final stage, instead of a queued one. */
  instant: boolean
  /** The state a freshly attached domain starts in. */
  domainStatus: string
  /** The state a validation retry moves a domain to. */
  domainAfterRetry: string
  /** Extra characters Cloudflare adds to a project's pages.dev name when the plain one is taken. */
  subdomainSuffix: string
  /** The accounts the token sees. */
  accounts: { id: string; name: string }[]
  /** Refuse to delete a project until its deployments are deleted. */
  deleteNeedsPurge: boolean
  /** Report `success: false` under a 200 for the next request to a path. */
  softFail: string | undefined
}

/**
 * Make the fake.
 * @param accountId - the Cloudflare account that owns the projects.
 * @returns the fake's fetch and state.
 */
export function fakeApis(accountId = 'acct'): FakeApis {
  let counter = 0
  const failures: { method: string; part: string; status: number; body: string }[] = []
  const state: FakeApis = {
    accountId,
    projects: new Map(),
    rrsets: new Map(),
    assets: new Map(),
    calls: [],
    deployOutcome: 'success',
    instant: false,
    domainStatus: 'pending',
    domainAfterRetry: 'active',
    subdomainSuffix: '',
    accounts: [{ id: accountId, name: 'Account' }],
    deleteNeedsPurge: false,
    softFail: undefined,
    failOnce: (method, part, status, body = '{"success":false,"errors":[{"message":"nope"}]}') => { failures.push({ method, part, status, body }) },
    fetch: async (url, init) => {
      const method = init?.method ?? 'GET'
      const { pathname, searchParams } = new URL(url)
      state.calls.push(`${method} ${pathname}`)
      const failure = failures.findIndex(item => item.method === method && pathname.includes(item.part))
      if (failure >= 0) {
        const [item] = failures.splice(failure, 1)
        return new Response(item!.body, { status: item!.status })
      }
      const raw = typeof init?.body === 'string' ? init.body : undefined
      const body = (raw === undefined ? undefined : JSON.parse(raw)) as Record<string, unknown> & unknown[]
      const json = (value: unknown, status = 200): Response =>
        new Response(JSON.stringify({ success: true, errors: [], result: value }), { status })
      const plain = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status })
      const none = (): Response => new Response(null, { status: 204 })
      const missing = (): Response => new Response('{"success":false,"errors":[{"message":"Not Found"}]}', { status: 404 })
      if (url.startsWith('https://desec.io/')) {
        const rr = /\/rrsets\/(?:([^/]+)\/([A-Z]+)\/)?$/u.exec(pathname)!
        if (rr[1] === undefined) {
          if (method === 'GET') return plain([...state.rrsets.values()])
          const sets = body as unknown[] as { subname: string; type: string; ttl: number; records: string[] }[]
          for (const item of sets) state.rrsets.set(`${item.subname}/${item.type}`, item)
          return plain(body)
        }
        const key = `${rr[1]}/${rr[2]!}`
        if (method === 'DELETE') { state.rrsets.delete(key); return none() }
        return state.rrsets.has(key) ? plain(state.rrsets.get(key)) : missing()
      }
      if (state.softFail !== undefined && pathname.includes(state.softFail)) {
        state.softFail = undefined
        return plain({ success: false, errors: [{ message: 'soft failure' }, {}] })
      }
      if (pathname === '/client/v4/accounts') return json(state.accounts)
      if (pathname === '/client/v4/pages/assets/check-missing') {
        return json((body as unknown as { hashes: string[] }).hashes.filter(hash => !state.assets.has(hash)))
      }
      if (pathname === '/client/v4/pages/assets/upload') {
        for (const item of body as unknown as { key: string; value: string; metadata: { contentType: string } }[]) {
          state.assets.set(item.key, { base64: item.value, contentType: item.metadata.contentType })
        }
        return json({ successful_key_count: body.length })
      }
      if (pathname === '/client/v4/pages/assets/upsert-hashes') return json({})
      const match = /^\/client\/v4\/accounts\/([^/]+)\/pages\/projects(?:\/([^/]+))?(\/.*)?$/u.exec(pathname)
      if (match === null || match[1] !== accountId) return missing()
      const rest = match[3] ?? ''
      if (match[2] === undefined) {
        if (method === 'POST') {
          const name = String(body.name)
          const project: FakeProject = { name, subdomain: `${name}${state.subdomainSuffix}.pages.dev`, domains: new Map(), deployments: [], purged: false }
          state.projects.set(name, project)
          return json(view(project), 201)
        }
        const page = Number(searchParams.get('page'))
        const per = Number(searchParams.get('per_page'))
        const all = [...state.projects.values()].map(project => view(project))
        return new Response(JSON.stringify({
          success: true,
          result: all.slice((page - 1) * per, page * per),
          result_info: { total_pages: Math.max(1, Math.ceil(all.length / per)) },
        }))
      }
      const project = state.projects.get(match[2])
      if (project === undefined) return missing()
      if (rest === '') {
        if (method === 'DELETE') {
          if (state.deleteNeedsPurge && !project.purged) return new Response('{"success":false,"errors":[{"message":"too many deployments"}]}', { status: 400 })
          state.projects.delete(project.name)
          return json(null)
        }
        return json(view(project))
      }
      if (rest === '/upload-token') return json({ jwt: 'jwt' })
      if (rest === '/deployments' && method === 'GET') return json(project.deployments.map(item => ({ id: item.id })))
      if (rest === '/deployments') {
        const form = init!.body as FormData
        const manifest = JSON.parse(form.get('manifest') as string) as Record<string, string>
        const absent = Object.values(manifest).filter(hash => !state.assets.has(hash))
        if (absent.length > 0) return new Response(`{"success":false,"errors":[{"message":"missing ${absent.join(',')}"}]}`, { status: 400 })
        const id = `dep${String(++counter)}`
        const outcome = state.deployOutcome
        const deployment: FakeDeployment = {
          id, url: `https://${id}.${project.subdomain}`, created_on: '2026-11-04T00:00:00Z',
          latest_stage: stageOf(outcome, state.instant),
          deployment_trigger: { metadata: { commit_message: form.get('commit_message') as string } },
          manifest, extra: [...form.keys()].filter(key => key !== 'manifest' && key !== 'branch' && key !== 'commit_message'),
        }
        project.deployments.unshift(deployment)
        return json(deployment, 201)
      }
      const dep = /^\/deployments\/([^/]+)$/u.exec(rest)
      if (dep !== null) {
        const found = project.deployments.find(item => item.id === dep[1])
        if (found === undefined) return missing()
        if (method === 'DELETE') {
          project.deployments = project.deployments.filter(item => item !== found)
          project.purged = true
          return json(null)
        }
        found.latest_stage = stageOf(state.deployOutcome, true)
        return json(found)
      }
      if (rest === '/domains') {
        const name = String(body.name)
        const domain: FakeDomain = { name, status: state.domainStatus }
        project.domains.set(name, domain)
        return json(domain, 201)
      }
      const dom = /^\/domains\/([^/]+)$/u.exec(rest)
      if (dom !== null) {
        const domain = project.domains.get(dom[1]!)
        if (domain === undefined) return missing()
        if (method === 'DELETE') { project.domains.delete(domain.name); return json(null) }
        if (method === 'PATCH') domain.status = state.domainAfterRetry
        return json(domain)
      }
      return missing()
    },
  }
  const stageOf = (outcome: FakeApis['deployOutcome'], final: boolean): { name: string; status: string } => {
    if (!final) return { name: 'queued', status: 'idle' }
    if (outcome === 'success') return { name: 'deploy', status: 'success' }
    return outcome === 'failure' ? { name: 'deploy', status: 'failure' } : { name: 'build', status: 'active' }
  }
  const view = (project: FakeProject) => ({
    name: project.name, subdomain: project.subdomain, domains: [...project.domains.keys()],
    latest_deployment: project.deployments[0] === undefined
      ? null
      : { id: project.deployments[0].id, created_on: project.deployments[0].created_on, latest_stage: project.deployments[0].latest_stage,
        deployment_trigger: project.deployments[0].deployment_trigger },
  })
  return state
}
