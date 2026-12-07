/**
 * The two HTTP APIs a site needs: deSEC for the DNS name and Cloudflare for the
 * Pages project that serves it. Both take the `fetch` to use, so tests drive
 * them without a network.
 *
 * @module @deepseek-ai/dsh-tool-sites/clients
 */

import { lookup, Resolver } from 'node:dns/promises'
import { blake3 } from '@noble/hashes/blake3.js'

/** The `fetch` the clients call. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/** A non-2xx answer from either API, with the status and the body text. */
export class ApiError extends Error {
  override readonly name = 'ApiError'

  /**
   * @param api - which API answered.
   * @param status - the HTTP status.
   * @param path - the request path.
   * @param body - the response body text, cut to a readable length.
   */
  constructor(readonly api: 'deSEC' | 'Cloudflare', readonly status: number, readonly path: string, body: string) {
    super(`${api} ${String(status)} on ${path}: ${body.slice(0, 300)}`)
  }
}

/**
 * Send one JSON request and read the answer.
 * @param fetcher - the fetch to use.
 * @param api - the API name for errors.
 * @param url - the full URL.
 * @param init - method, headers, and body.
 * @returns the parsed body, or undefined for an empty one; 404 answers `null` when `missingOk`.
 */
async function call<T>(
  fetcher: Fetch, api: 'deSEC' | 'Cloudflare', url: string, init: RequestInit & { missingOk?: boolean },
): Promise<T | null | undefined> {
  const { missingOk, ...rest } = init
  const response = await fetcher(url, rest)
  if (missingOk === true && response.status === 404) return null
  const text = await response.text()
  if (!response.ok) throw new ApiError(api, response.status, new URL(url).pathname, text)
  return text === '' ? undefined : JSON.parse(text) as T
}

/**
 * An answer a call cannot do without.
 * @param value - the parsed body.
 * @param path - the request path, for the error.
 * @returns the value.
 */
function required<T>(value: T | null | undefined, path: string): T {
  if (value === null || value === undefined) throw new Error(`Cloudflare answered ${path} with an empty body`)
  return value
}

/** deSEC's nameservers, which answer for every zone it hosts. */
const DESEC_NAMESERVERS = ['ns1.desec.io', 'ns2.desec.org']

/**
 * A name's CNAME as deSEC's nameservers answer it, bypassing every cache.
 * @param host - the full name.
 * @returns the CNAME targets.
 */
export async function authoritativeCname(host: string): Promise<string[]> {
  const servers = (await Promise.all(DESEC_NAMESERVERS.map(async name => (await lookup(name, { family: 4 })).address)))
  const resolver = new Resolver({ timeout: 3000, tries: 1 })
  resolver.setServers(servers)
  return await resolver.resolveCname(host)
}

/** One deSEC record set. */
export interface RRset {
  readonly subname: string
  readonly type: string
  readonly ttl: number
  readonly records: readonly string[]
}

/** The deSEC calls a site makes, all inside one zone. */
export class Desec {
  /**
   * @param fetcher - the fetch to use.
   * @param token - the deSEC API token.
   * @param zone - the zone the token manages, e.g. `dshai.reggilion.com`.
   * @param lookup - resolves a name's CNAME at deSEC's own nameservers.
   */
  constructor(
    private readonly fetcher: Fetch,
    private readonly token: string,
    readonly zone: string,
    private readonly lookup: (host: string) => Promise<string[]> = authoritativeCname,
  ) {}

  private async request<T>(path: string, init: RequestInit & { missingOk?: boolean } = {}): Promise<T | null | undefined> {
    return await call<T>(this.fetcher, 'deSEC', `https://desec.io/api/v1/domains/${this.zone}${path}`, {
      ...init,
      headers: { Authorization: `Token ${this.token}`, 'Content-Type': 'application/json' },
    })
  }

  /**
   * Every record set in the zone.
   * @returns the record sets.
   */
  async list(): Promise<RRset[]> {
    return await this.request<RRset[]>('/rrsets/') ?? []
  }

  /**
   * One record set.
   * @param subname - the label below the zone.
   * @param type - the record type.
   * @returns the record set, or null when absent.
   */
  async get(subname: string, type: string): Promise<RRset | null> {
    return await this.request<RRset>(`/rrsets/${subname}/${type}/`, { missingOk: true }) ?? null
  }

  /**
   * Create or replace one record set.
   * @param rrset - the record set.
   */
  async put(rrset: RRset): Promise<void> {
    // A bulk PUT on the collection upserts, so one call serves both a new and an existing name.
    await this.request('/rrsets/', { method: 'PUT', body: JSON.stringify([rrset]) })
  }

  /**
   * Whether deSEC's nameservers answer a name's CNAME yet: deSEC publishes a
   * change a little after accepting it. The authoritative servers are asked
   * directly, because asking a public resolver too early makes it cache "no such
   * name" for the zone's negative TTL (an hour), which is exactly what breaks
   * certificate validation.
   * @param host - the full name.
   * @param target - the CNAME target it must point at.
   * @returns true once a deSEC nameserver answers with that target.
   */
  async visible(host: string, target: string): Promise<boolean> {
    try {
      return (await this.lookup(host)).some(name => `${name.replace(/\.$/u, '')}.` === target)
    } catch {
      return false
    }
  }

  /**
   * Delete one record set; an absent one is not an error.
   * @param subname - the label below the zone.
   * @param type - the record type.
   */
  async remove(subname: string, type: string): Promise<void> {
    await this.request(`/rrsets/${subname}/${type}/`, { method: 'DELETE', missingOk: true })
  }
}

/** One Cloudflare Pages project, as far as a site reads it. */
export interface PagesProject {
  readonly name: string
  /** The project's `*.pages.dev` host: the target of the site's CNAME record. */
  readonly subdomain: string
  readonly domains?: readonly string[]
  readonly created_on?: string
  readonly latest_deployment?: PagesDeployment | null
}

/** One Pages deployment. */
export interface PagesDeployment {
  readonly id: string
  readonly url?: string
  readonly created_on?: string
  readonly latest_stage?: { readonly name: string; readonly status: string }
  readonly deployment_trigger?: { readonly metadata?: { readonly commit_message?: string } }
}

/** A custom domain on a Pages project. */
export interface PagesDomain {
  readonly name: string
  /** `initializing`, `pending`, `active`, `deactivated`, `blocked`, or `error`. */
  readonly status: string
  readonly verification_data?: { readonly status?: string; readonly error_message?: string }
  readonly validation_data?: { readonly status?: string; readonly error_message?: string }
}

/** One file of a site: its path inside the site and its bytes. */
export interface DeployFile {
  readonly path: string
  readonly bytes: Uint8Array
}

/** Files Pages reads as configuration instead of serving as assets; they travel beside the manifest. */
export const PAGES_SPECIAL = new Set(['_headers', '_redirects', '_routes.json'])

/** Content types Pages sends for the files a site is made of. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json', map: 'application/json',
  webmanifest: 'application/manifest+json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
  ttf: 'font/ttf', otf: 'font/otf', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8',
  xml: 'application/xml', wasm: 'application/wasm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4',
  webm: 'video/webm', pdf: 'application/pdf', glb: 'model/gltf-binary', gltf: 'model/gltf+json', cur: 'image/x-icon',
}

/**
 * A file's extension without the dot, lower-case.
 * @param path - the file path.
 * @returns the extension, or an empty string.
 */
function extension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/**
 * The content type Pages serves a path with.
 * @param path - the file path.
 * @returns the MIME type.
 */
export function contentType(path: string): string {
  return CONTENT_TYPES[extension(path)] ?? 'application/octet-stream'
}

/**
 * The key Pages stores an asset under: the first 32 hex digits of the BLAKE3
 * hash of the base64 text followed by the extension, as Wrangler computes it.
 * @param base64 - the file's bytes as base64.
 * @param path - the file path.
 * @returns the asset key.
 */
export function assetHash(base64: string, path: string): string {
  return Buffer.from(blake3(new TextEncoder().encode(base64 + extension(path)))).toString('hex').slice(0, 32)
}

/** The Cloudflare API's answer envelope. */
interface Envelope<T> {
  readonly success?: boolean
  readonly result?: T
  readonly result_info?: { readonly total_pages?: number }
  readonly errors?: readonly { readonly message?: string }[]
}

/** The largest upload request: assets are sent in batches under these limits. */
const UPLOAD_BATCH = { files: 50, bytes: 20 * 1024 * 1024 }

const CLOUDFLARE = 'https://api.cloudflare.com/client/v4'

/** The Cloudflare calls a site makes: Pages projects, their deployments, and their custom domains in one account. */
export class Cloudflare {
  /**
   * @param fetcher - the fetch to use.
   * @param token - an API token with Account > Cloudflare Pages > Edit.
   * @param accountId - the account that owns the Pages projects.
   */
  constructor(private readonly fetcher: Fetch, private readonly token: string, readonly accountId: string) {}

  /**
   * One call to the API; the envelope's `success: false` is an error even under a 2xx status.
   * @param url - the full URL.
   * @param init - method, body, and an alternative bearer token.
   * @returns the envelope, or null for a 404 when `missingOk`.
   */
  private async api<T>(url: string, init: RequestInit & { missingOk?: boolean; bearer?: string } = {}): Promise<Envelope<T> | null> {
    const { bearer, headers, ...rest } = init
    const json = typeof rest.body === 'string' ? { 'Content-Type': 'application/json' } : {}
    const body = await call<Envelope<T>>(this.fetcher, 'Cloudflare', url, {
      ...rest, headers: { Authorization: `Bearer ${bearer ?? this.token}`, ...json, ...headers as Record<string, string> | undefined },
    })
    if (body === null) return null
    if (body === undefined) return {}
    if (body.success === false) {
      throw new ApiError('Cloudflare', 400, new URL(url).pathname, body.errors?.map(error => error.message ?? '').join('; ') ?? 'success false')
    }
    return body
  }

  private async account<T>(path: string, init: RequestInit & { missingOk?: boolean } = {}): Promise<Envelope<T> | null> {
    return await this.api<T>(`${CLOUDFLARE}/accounts/${this.accountId}${path}`, init)
  }

  /**
   * The accounts the token can see.
   * @returns their ids and names.
   */
  async accounts(): Promise<{ id: string; name: string }[]> {
    return (await this.api<{ id: string; name: string }[]>(`${CLOUDFLARE}/accounts`))?.result ?? []
  }

  /**
   * One Pages project.
   * @param project - the project name.
   * @returns the project, or null when absent.
   */
  async project(project: string): Promise<PagesProject | null> {
    return (await this.account<PagesProject>(`/pages/projects/${project}`, { missingOk: true }))?.result ?? null
  }

  /**
   * Every Pages project in the account, every page.
   * @returns the projects.
   */
  async projects(): Promise<PagesProject[]> {
    const all: PagesProject[] = []
    for (let page = 1; ; page++) {
      const body = await this.account<PagesProject[]>(`/pages/projects?page=${String(page)}&per_page=50`)
      const batch = body?.result ?? []
      all.push(...batch)
      if (batch.length === 0 || page >= (body?.result_info?.total_pages ?? page)) return all
    }
  }

  /**
   * Create a Pages project for direct uploads, with `main` as its production branch.
   * @param project - the project name.
   * @returns the project.
   */
  async createProject(project: string): Promise<PagesProject> {
    return required((await this.account<PagesProject>('/pages/projects', {
      method: 'POST', body: JSON.stringify({ name: project, production_branch: 'main' }),
    }))?.result, '/pages/projects')
  }

  /**
   * Delete a Pages project. A project with many deployments must lose them first, so a refusal
   * deletes the deployments and asks again.
   * @param project - the project name.
   */
  async deleteProject(project: string): Promise<void> {
    try {
      await this.account(`/pages/projects/${project}`, { method: 'DELETE', missingOk: true })
    } catch (error: unknown) {
      if (!(error instanceof ApiError)) throw error
      for (const deployment of await this.deployments(project)) {
        await this.account(`/pages/projects/${project}/deployments/${deployment.id}?force=true`, { method: 'DELETE', missingOk: true })
      }
      await this.account(`/pages/projects/${project}`, { method: 'DELETE', missingOk: true })
    }
  }

  /**
   * A project's recent deployments.
   * @param project - the project name.
   * @returns the deployments, newest first.
   */
  async deployments(project: string): Promise<PagesDeployment[]> {
    return (await this.account<PagesDeployment[]>(`/pages/projects/${project}/deployments`))?.result ?? []
  }

  /**
   * One deployment.
   * @param project - the project name.
   * @param id - the deployment id.
   * @returns the deployment, or null when absent.
   */
  async deployment(project: string, id: string): Promise<PagesDeployment | null> {
    return (await this.account<PagesDeployment>(`/pages/projects/${project}/deployments/${id}`, { missingOk: true }))?.result ?? null
  }

  /**
   * Upload a site's files and create a production deployment from them: the
   * missing assets are uploaded under their hashes, then one deployment names every path's hash.
   * @param project - the project name.
   * @param files - every file of the site.
   * @param message - the deployment's commit message (shown in the dashboard; the site list reads its title from it).
   * @returns the new deployment.
   */
  async deploy(project: string, files: readonly DeployFile[], message: string): Promise<PagesDeployment> {
    const special = files.filter(file => PAGES_SPECIAL.has(file.path))
    const assets = files.filter(file => !PAGES_SPECIAL.has(file.path)).map((file) => {
      const base64 = Buffer.from(file.bytes).toString('base64')
      return { path: `/${file.path}`, base64, hash: assetHash(base64, file.path), type: contentType(file.path) }
    })
    const jwt = required((await this.account<{ jwt: string }>(`/pages/projects/${project}/upload-token`))?.result, 'upload-token').jwt
    const upload = { bearer: jwt, method: 'POST' }
    const unique = [...new Map(assets.map(asset => [asset.hash, asset])).values()]
    const missing = new Set((await this.api<string[]>(`${CLOUDFLARE}/pages/assets/check-missing`, {
      ...upload, body: JSON.stringify({ hashes: unique.map(asset => asset.hash) }),
    }))?.result ?? [])
    const batches: (typeof unique)[] = []
    let current: typeof unique = []
    let size = 0
    for (const asset of unique.filter(item => missing.has(item.hash))) {
      if (current.length > 0 && (current.length >= UPLOAD_BATCH.files || size + asset.base64.length > UPLOAD_BATCH.bytes)) {
        batches.push(current)
        current = []
        size = 0
      }
      current.push(asset)
      size += asset.base64.length
    }
    if (current.length > 0) batches.push(current)
    for (const batch of batches) {
      const payload = batch.map(asset => ({ key: asset.hash, value: asset.base64, metadata: { contentType: asset.type }, base64: true }))
      await this.api(`${CLOUDFLARE}/pages/assets/upload`, { ...upload, body: JSON.stringify(payload) })
    }
    await this.api(`${CLOUDFLARE}/pages/assets/upsert-hashes`, { ...upload, body: JSON.stringify({ hashes: unique.map(asset => asset.hash) }) })
    const form = new FormData()
    form.append('manifest', JSON.stringify(Object.fromEntries(assets.map(asset => [asset.path, asset.hash]))))
    form.append('branch', 'main')
    form.append('commit_message', message)
    for (const file of special) form.append(file.path, new Blob([Buffer.from(file.bytes)]), file.path)
    return required((await this.account<PagesDeployment>(`/pages/projects/${project}/deployments`, { method: 'POST', body: form }))?.result, 'deployments')
  }

  /**
   * Attach a custom domain to a project. The domain is validated through its CNAME record.
   * @param project - the project name.
   * @param domain - the host name.
   * @returns the domain.
   */
  async addDomain(project: string, domain: string): Promise<PagesDomain> {
    return required((await this.account<PagesDomain>(`/pages/projects/${project}/domains`, {
      method: 'POST', body: JSON.stringify({ name: domain }),
    }))?.result, '/domains')
  }

  /**
   * A project's custom domain.
   * @param project - the project name.
   * @param domain - the host name.
   * @returns the domain, or null when not attached.
   */
  async domain(project: string, domain: string): Promise<PagesDomain | null> {
    return (await this.account<PagesDomain>(`/pages/projects/${project}/domains/${domain}`, { missingOk: true }))?.result ?? null
  }

  /**
   * Ask Cloudflare to check a custom domain's CNAME again now instead of at its next scheduled check.
   * @param project - the project name.
   * @param domain - the host name.
   * @returns the domain after the retry.
   */
  async retryDomain(project: string, domain: string): Promise<PagesDomain | null> {
    return (await this.account<PagesDomain>(`/pages/projects/${project}/domains/${domain}`, { method: 'PATCH', missingOk: true }))?.result ?? null
  }

  /**
   * Detach a custom domain; an absent one is not an error.
   * @param project - the project name.
   * @param domain - the host name.
   */
  async removeDomain(project: string, domain: string): Promise<void> {
    await this.account(`/pages/projects/${project}/domains/${domain}`, { method: 'DELETE', missingOk: true })
  }
}
