/**
 * Sites: small static web pages the agent builds, each served at
 * `https://<name>.<zone>` by its own Cloudflare Pages project, with the name
 * pointed there by a deSEC CNAME record.
 *
 * The DNS zone stays at deSEC on purpose: its API token can touch only that
 * zone, so a leaked token never reaches the parent domain's records, and the
 * Cloudflare token needs nothing but Pages.
 *
 * Publishing replaces the whole site with the given files in one direct
 * upload. The service adds a `robots.txt` that keeps search engines out unless
 * the site brings its own.
 *
 * Removing a site deletes the DNS record first, then detaches the domain, then
 * deletes the Pages project, so a name never points at a project that no
 * longer claims it.
 *
 * @module @deepseek-ai/dsh-tool-sites/sites
 */

import type { Cloudflare, DeployFile, Desec, PagesDeployment, PagesDomain, PagesProject } from './clients.ts'

/** A site name: one DNS label of lowercase letters, digits, and inner hyphens. */
export const SITE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u

/** Names that are never sites. */
const RESERVED = new Set(['www', 'mail', 'api', 'ns', 'ns1', 'ns2'])

/** Limits that keep one publish inside what a Pages deployment accepts comfortably (Pages allows 20,000 files of 25 MiB). */
export const LIMITS = { files: 1000, fileBytes: 25 * 1024 * 1024, totalBytes: 75 * 1024 * 1024 }

/** One file the caller supplies: text, or bytes as base64. */
export type SiteFileContent = string | { readonly base64: string }

/** What the service is configured with. */
export interface SiteSettings {
  /** The DNS zone sites live in. */
  readonly zone: string
  /** The Pages project name prefix. */
  readonly projectPrefix: string
  /** The CNAME record's TTL in seconds. */
  readonly ttl: number
  /** Whether a site without its own `robots.txt` gets one that keeps search engines out. */
  readonly noindex: boolean
}

/** A request to publish a site. */
export interface PublishRequest {
  readonly name: string
  /** Every file of the site, keyed by its path; must include `index.html`. */
  readonly files: Readonly<Record<string, SiteFileContent>>
  /** A one-line title, shown in the site list. */
  readonly title?: string
  /** Seconds to wait for the deployment; 0 returns at once. */
  readonly waitSeconds?: number
}

/** What a publish did. */
export interface PublishResult {
  readonly name: string
  /** The address to give the user: https once it serves, http before. */
  readonly url: string
  readonly httpsReady: boolean
  /** The project's own `*.pages.dev` address, which serves the site as soon as it is deployed. */
  readonly project: string
  readonly deployment: string
  /** The deployment's state: built, building, errored, or unknown when not waited for. */
  readonly build: string
  readonly created: boolean
  readonly files: number
  readonly bytes: number
  /** What the user should know: first-publish delays, a failed deployment. */
  readonly notes: readonly string[]
}

/** One site as listed. */
export interface SiteEntry {
  readonly name: string
  readonly url: string
  readonly title: string
  /** Whether the DNS name points at Pages. */
  readonly dns: boolean
  /** Whether the Pages project exists. */
  readonly live: boolean
  readonly updatedAt?: string
}

/** What one HTTPS repair pass found and did for a site. */
export interface SecureResult {
  readonly name: string
  /** The host name the site answers on. */
  readonly host: string
  /** The custom domain state Cloudflare reports, or null when the domain is not attached. */
  readonly domain: string | null
  /** Why Cloudflare could not validate the domain, when it says. */
  readonly error: string | null
  /** Whether a request to the host answered over https with a certificate for it. */
  readonly serving: boolean
}

/** A site's state, piece by piece. */
export interface SiteStatus {
  readonly name: string
  readonly url: string
  /** The project's `*.pages.dev` address, or null without a project. */
  readonly project: string | null
  readonly dns: string | null
  /** The custom domain's state at Cloudflare: pending until the CNAME validates and the certificate issues, then active. */
  readonly domain: string | null
  readonly domainError: string | null
  /** The latest deployment's state. */
  readonly build: string | null
  readonly buildError: string | null
  /** What a request to the site answered, for http and https. */
  readonly reachable: { readonly http: string; readonly https: string }
}

/** A site the caller named badly, or files the service refuses. */
export class SiteError extends Error {
  override readonly name = 'SiteError'
}

/**
 * Check a site name.
 * @param name - the requested name.
 * @returns the name.
 */
export function checkName(name: string): string {
  if (!SITE_NAME.test(name)) {
    throw new SiteError(`"${name}" is not a site name: use 1-40 lowercase letters, digits, and inner hyphens, like "solar-system"`)
  }
  if (RESERVED.has(name)) throw new SiteError(`"${name}" is reserved; pick another name`)
  return name
}

/**
 * Check a file path inside a site.
 * @param path - the path, with forward slashes.
 * @returns the normalized path.
 */
export function checkPath(path: string): string {
  const clean = path.replace(/\\/gu, '/').replace(/^\.\//u, '')
  const parts = clean.split('/')
  if (clean === '' || clean.startsWith('/') || /^[a-z]:/iu.test(clean) || parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new SiteError(`"${path}" is not a relative file path inside the site`)
  }
  if (parts[0] === '.git') throw new SiteError(`"${path}" is inside .git`)
  return clean
}

/**
 * The deployment's files: the caller's, checked and sized, plus a robots.txt when wanted.
 * @param files - the files to publish, keyed by path.
 * @param noindex - whether to add a `robots.txt` that keeps search engines out.
 * @returns the files and the caller's byte total.
 */
export function siteFiles(files: Readonly<Record<string, SiteFileContent>>, noindex: boolean): { files: DeployFile[]; bytes: number } {
  const out = new Map<string, DeployFile>()
  let bytes = 0
  for (const [raw, content] of Object.entries(files)) {
    const path = checkPath(raw)
    // `_worker.js` makes Pages run the site's code; sites are static.
    if (path === '_worker.js') throw new SiteError('"_worker.js" would run server code; sites are static hosting only')
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content.base64, 'base64')
    if (data.length > LIMITS.fileBytes) throw new SiteError(`"${path}" is ${String(data.length)} bytes; one file may be at most ${String(LIMITS.fileBytes)}`)
    bytes += data.length
    out.set(path, { path, bytes: data })
  }
  if (!out.has('index.html')) throw new SiteError('a site needs an index.html at its root')
  if (out.size > LIMITS.files) throw new SiteError(`a site may have at most ${String(LIMITS.files)} files; this one has ${String(out.size)}`)
  if (bytes > LIMITS.totalBytes) throw new SiteError(`a site may be at most ${String(LIMITS.totalBytes)} bytes; this one is ${String(bytes)}`)
  if (noindex && !out.has('robots.txt')) out.set('robots.txt', { path: 'robots.txt', bytes: Buffer.from('User-agent: *\nDisallow: /\n') })
  return { files: [...out.values()], bytes }
}

/** How a site check reaches the network; tests replace it. */
export type Probe = (url: string) => Promise<string>

/** Waits between deployment checks; tests replace it. */
export type Sleep = (ms: number) => Promise<void>

/** The shortest gap between two validation retries for one site: Cloudflare re-checks a pending domain by itself every few minutes. */
export const NUDGE_EVERY_MS = 2 * 60 * 1000

/** The commit message of a deployment that carries no title. */
const UNTITLED = /^Publish /u

/**
 * The title a project's latest deployment carries.
 * @param project - the Pages project.
 * @returns the title, or an empty string.
 */
function titleOf(project: PagesProject | null | undefined): string {
  const message = project?.latest_deployment?.deployment_trigger?.metadata?.commit_message ?? ''
  return UNTITLED.test(message) ? '' : message
}

/** The sites in one zone, backed by one Cloudflare account: publish, list, check, and take down. */
export class Sites {
  /** When each project's domain was last asked to validate again. */
  private readonly nudged = new Map<string, number>()

  /**
   * @param settings - zone, project prefix, TTL, and robots policy.
   * @param desec - the zone's DNS client.
   * @param cloudflare - the Cloudflare Pages client.
   * @param probe - fetches a URL and describes the answer.
   * @param sleep - waits between deployment checks.
   * @param now - the clock.
   */
  constructor(
    private readonly settings: SiteSettings,
    private readonly desec: Desec,
    private readonly cloudflare: Cloudflare,
    private readonly probe: Probe,
    private readonly sleep: Sleep,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * A site's host name.
   * @param name - the site name.
   * @returns `<name>.<zone>`.
   */
  host(name: string): string {
    return `${name}.${this.settings.zone}`
  }

  private projectName(name: string): string {
    return `${this.settings.projectPrefix}${name}`
  }

  /**
   * Publish a site, creating its Pages project, custom domain, and DNS name the first time.
   * @param request - the name, files, and options.
   * @returns what was published and where.
   */
  async publish(request: PublishRequest): Promise<PublishResult> {
    const name = checkName(request.name)
    const host = this.host(name)
    const { files, bytes } = siteFiles(request.files, this.settings.noindex)
    const projectName = this.projectName(name)
    let project = await this.cloudflare.project(projectName)
    const created = project === null
    // Without a new title the site keeps the one it has.
    const title = request.title?.replace(/\s+/gu, ' ').trim().slice(0, 200) || titleOf(project)
    project ??= await this.cloudflare.createProject(projectName)
    // The files go up first: a name is pointed at the project only once the project has something to serve.
    const deployment = await this.cloudflare.deploy(projectName, files, title === '' ? `Publish ${name}` : title)
    const wait = request.waitSeconds ?? 90
    const build = await this.awaitDeployment(projectName, deployment, wait)
    if (build.status !== 'errored') await this.point(name, host, projectName, project.subdomain, created)
    // A brand-new name is not probed: an early lookup makes the local resolver cache "not found" for minutes.
    const httpsReady = wait > 0 && await this.secure(projectName, host, !created)
    const notes: string[] = []
    if (build.status === 'errored') {
      notes.push(`The deployment failed${build.stage === undefined ? '' : ` at ${build.stage}`}; the domain and DNS were left as they were.`)
    }
    else if (build.status !== 'built') notes.push('The deployment is still running; the site updates within a minute or two.')
    if (created) notes.push('A new name can take a few minutes to resolve everywhere (DNS TTL and resolver caches).')
    if (!httpsReady) {
      notes.push(`HTTPS is not serving yet (Cloudflare validates the CNAME, then issues the certificate; usually a few minutes). http://${host} may work meanwhile;`
        + ` the project already answers at https://${project.subdomain}. Run site status later, which also asks Cloudflare to validate again.`)
    }
    return {
      name, url: `${httpsReady ? 'https' : 'http'}://${host}/`, httpsReady, project: `https://${project.subdomain}/`,
      deployment: deployment.id, build: build.status, created, files: files.length, bytes, notes,
    }
  }

  /**
   * Attach the custom domain to the project, then point the site's DNS name at it.
   * @param name - the site name.
   * @param host - the site's host name.
   * @param project - the project name.
   * @param subdomain - the project's `*.pages.dev` host.
   * @param created - whether the project is new, so cannot hold the domain yet.
   */
  private async point(name: string, host: string, project: string, subdomain: string, created: boolean): Promise<void> {
    // Cloudflare answers for a custom domain only after the project claims it; the CNAME alone ends in a 522.
    if (created || await this.cloudflare.domain(project, host) === null) await this.cloudflare.addDomain(project, host)
    const target = `${subdomain}.`
    const record = await this.desec.get(name, 'CNAME')
    if (record?.records[0] !== target) await this.desec.put({ subname: name, type: 'CNAME', ttl: this.settings.ttl, records: [target] })
    for (let tries = 0; tries < 20 && !await this.desec.visible(host, target); tries++) await this.sleep(3000)
  }

  /**
   * Wait for a deployment to finish its last stage.
   * @param project - the project name.
   * @param deployment - the deployment as created.
   * @param seconds - how long to wait at most.
   * @returns the state: built, errored, `unknown` when not waited for, `building` when time ran out.
   */
  private async awaitDeployment(
    project: string, deployment: PagesDeployment, seconds: number,
  ): Promise<{ status: string; stage?: string }> {
    if (seconds <= 0) return { status: 'unknown' }
    const deadline = this.now() + seconds * 1000
    let current: PagesDeployment | null = deployment
    for (;;) {
      const stage = current?.latest_stage
      if (stage?.name === 'deploy' && stage.status === 'success') return { status: 'built' }
      if (stage?.status === 'failure' || stage?.status === 'canceled') return { status: 'errored', stage: stage.name }
      if (this.now() >= deadline) return { status: 'building' }
      await this.sleep(2000)
      current = await this.cloudflare.deployment(project, deployment.id)
    }
  }

  /**
   * Get HTTPS working: ask Cloudflare to validate a pending custom domain again, and report
   * whether https actually answers.
   * @param project - the project name.
   * @param host - the site's host name.
   * @param check - whether to ask the site itself; false answers not ready.
   * @returns whether https serves the site now.
   */
  async secure(project: string, host: string, check = true): Promise<boolean> {
    const domain = await this.cloudflare.domain(project, host)
    const last = this.nudged.get(project) ?? Number.NEGATIVE_INFINITY
    // Cloudflare checks a pending domain's CNAME on its own schedule; asking more often only restarts nothing and wastes calls.
    if (domain !== null && domain.status !== 'active' && this.now() - last >= NUDGE_EVERY_MS) {
      this.nudged.set(project, this.now())
      await this.cloudflare.retryDomain(project, host)
    }
    return check && /^[23]/u.test(await this.probe(`https://${host}/`))
  }

  /**
   * Repair HTTPS for every site, or for one: ask Cloudflare to validate pending domains again and
   * report what each host actually serves. Publish and status already take this path for the site they touch.
   * @param name - one site, or every live site with a DNS name when omitted.
   * @returns one row per site checked.
   */
  async secureAll(name?: string): Promise<SecureResult[]> {
    const names = name === undefined
      ? (await this.list()).filter(site => site.live && site.dns).map(site => site.name)
      : [name]
    const results: SecureResult[] = []
    for (const site of names) {
      const project = this.projectName(site)
      const host = this.host(site)
      const serving = await this.secure(project, host)
      const domain = await this.cloudflare.domain(project, host)
      results.push({ name: site, host, domain: domain?.status ?? null, error: domainError(domain), serving })
    }
    return results
  }

  /**
   * Every site: DNS names pointing at Pages and the projects behind them.
   * @returns the sites, by name.
   */
  async list(): Promise<SiteEntry[]> {
    const [records, projects] = await Promise.all([this.desec.list(), this.cloudflare.projects()])
    const named = new Set(records.filter(rr => rr.type === 'CNAME' && /\.pages\.dev\.$/u.test(rr.records[0] ?? '')).map(rr => rr.subname))
    const byName = new Map<string, PagesProject>()
    const prefix = this.settings.projectPrefix
    for (const project of projects) if (project.name.startsWith(prefix)) byName.set(project.name.slice(prefix.length), project)
    return [...new Set([...named, ...byName.keys()])].toSorted().map((name) => {
      const project = byName.get(name)
      return {
        name, url: `https://${this.host(name)}/`, title: titleOf(project), dns: named.has(name), live: project !== undefined,
        ...project?.latest_deployment?.created_on === undefined ? {} : { updatedAt: project.latest_deployment.created_on },
      }
    })
  }

  /**
   * Everything about one site, including whether it answers.
   * @param name - the site name.
   * @returns its state.
   */
  async status(name: string): Promise<SiteStatus> {
    checkName(name)
    const projectName = this.projectName(name)
    const host = this.host(name)
    const [project, record] = await Promise.all([this.cloudflare.project(projectName), this.desec.get(name, 'CNAME')])
    if (project !== null && record !== null) await this.secure(projectName, host, false)
    const domain = project === null ? null : await this.cloudflare.domain(projectName, host)
    const latest = project?.latest_deployment ?? null
    const [http, https] = await Promise.all([this.probe(`http://${host}/`), this.probe(`https://${host}/`)])
    const stage = latest?.latest_stage
    return {
      name,
      url: `https://${host}/`,
      project: project === null ? null : `https://${project.subdomain}/`,
      dns: record?.records[0] ?? null,
      domain: domain?.status ?? null,
      domainError: domainError(domain),
      build: stage === undefined ? null : stage.status === 'success' && stage.name === 'deploy' ? 'built' : `${stage.name} ${stage.status}`,
      buildError: stage?.status === 'failure' ? `failed at ${stage.name}` : null,
      reachable: { http, https },
    }
  }

  /**
   * Take a site down: the DNS name, then the custom domain, then the Pages project.
   * @param name - the site name.
   * @returns what was done.
   */
  async remove(name: string): Promise<string[]> {
    checkName(name)
    const projectName = this.projectName(name)
    const done: string[] = []
    await this.desec.remove(name, 'CNAME')
    done.push(`removed the DNS name ${this.host(name)}`)
    const project = await this.cloudflare.project(projectName)
    if (project === null) return [...done, `no Pages project ${projectName}`]
    await this.cloudflare.removeDomain(projectName, this.host(name))
    done.push('detached the custom domain')
    await this.cloudflare.deleteProject(projectName)
    done.push(`deleted the Pages project ${projectName} (publishing the name again creates it afresh)`)
    return done
  }
}

/**
 * Why Cloudflare cannot validate a domain, when it says.
 * @param domain - the custom domain, or null.
 * @returns the message, or null.
 */
function domainError(domain: PagesDomain | null): string | null {
  return domain?.verification_data?.error_message ?? domain?.validation_data?.error_message ?? null
}
