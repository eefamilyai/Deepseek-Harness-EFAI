/**
 * `@deepseek-ai/dsh-tool-sites`: the `site` tool, which publishes static web
 * pages the agent builds at `https://<name>.<zone>` so the user sees them in a
 * browser: illustrations, slide decks, interactive explainers, charts, reports.
 *
 * Each site is a Cloudflare Pages project; a deSEC CNAME record points the name
 * at it and Cloudflare validates the name and issues its certificate. The deSEC
 * token comes from the `DESEC_TOKEN` environment variable and the Cloudflare
 * token (Account > Cloudflare Pages > Edit) from `CLOUDFLARE_PAGES_TOKEN`; on
 * Windows the user's stored environment is read too, so a variable set after
 * the Host started works. The account id comes from the `accountId` setting,
 * `CLOUDFLARE_ACCOUNT_ID`, or the token's only account.
 *
 * ```yaml
 * - id: tool-sites
 *   name: '@deepseek-ai/dsh-tool-sites'
 *   config:
 *     zone: dshai.reggilion.com
 * ```
 *
 * @module @deepseek-ai/dsh-tool-sites
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-tools'
import { Cloudflare, Desec, type Fetch } from './clients.ts'
import { probe, readSiteFolder, run, secret } from './local.ts'
import { Sites } from './sites.ts'
import { siteTool } from './tool.ts'

export { ApiError, assetHash, authoritativeCname, Cloudflare, contentType, Desec, PAGES_SPECIAL } from './clients.ts'
export type { DeployFile, Fetch, PagesDeployment, PagesDomain, PagesProject, RRset } from './clients.ts'
export { checkName, checkPath, LIMITS, SITE_NAME, SiteError, siteFiles, Sites } from './sites.ts'
export type { PublishRequest, PublishResult, SiteEntry, SiteFileContent, SiteSettings, SiteStatus } from './sites.ts'
export { probe, readSiteFolder, secret } from './local.ts'
export { filesFrom, SITE_ACTIONS, siteTool } from './tool.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-sites'

/** Required service: the tool registry. */
export const inject = ['tools']

/** Plugin configuration. */
export interface Config {
  /** The deSEC zone sites live in. */
  zone: string
  /** The environment variable holding the deSEC token. */
  tokenEnv: string
  /** The environment variable holding the Cloudflare API token. */
  cloudflareTokenEnv: string
  /** The Cloudflare account that owns the Pages projects; empty reads `CLOUDFLARE_ACCOUNT_ID`, then the token's only account. */
  accountId: string
  /** The Pages project name prefix. */
  projectPrefix: string
  /** The CNAME record TTL in seconds (deSEC's minimum for the zone applies). */
  ttl: number
  /** Whether a site without its own robots.txt keeps search engines out. */
  noindex: boolean
}

export const Config: z<Config> = z.object({
  zone: z.string().default('dshai.reggilion.com').description('The deSEC zone sites are published in: each site is <name>.<zone>.'),
  tokenEnv: z.string().default('DESEC_TOKEN').description('The environment variable holding the deSEC API token for the zone.'),
  cloudflareTokenEnv: z.string().default('CLOUDFLARE_PAGES_TOKEN')
    .description('The environment variable holding a Cloudflare API token with Account > Cloudflare Pages > Edit.'),
  accountId: z.string().default('')
    .description('The Cloudflare account id that owns the Pages projects. Empty reads CLOUDFLARE_ACCOUNT_ID, then uses the token\'s only account.'),
  projectPrefix: z.string().default('dshai-').description('The prefix of every site\'s Pages project name.'),
  ttl: z.natural().min(60).default(900).description('The TTL of each site\'s CNAME record, in seconds.'),
  noindex: z.boolean().default(true).description('Give a site without its own robots.txt one that keeps search engines out.'),
})

/** The process-level pieces the plugin reads; tests replace them. */
export interface Environment {
  readonly env: NodeJS.ProcessEnv
  readonly platform: NodeJS.Platform
  readonly fetch: Fetch
  readonly run: typeof run
}

/**
 * Build the sites service from the config and the stored credentials.
 * @param config - the plugin config.
 * @param environment - environment, platform, fetch, and program runner.
 * @returns the service.
 */
export async function createSites(config: Config, environment: Environment): Promise<Sites> {
  const desecToken = await secret(config.tokenEnv, environment.env, environment.run, environment.platform)
  if (desecToken === undefined) {
    throw new Error(`the deSEC token is not set: put it in the ${config.tokenEnv} environment variable`)
  }
  const cloudflareToken = await secret(config.cloudflareTokenEnv, environment.env, environment.run, environment.platform)
  if (cloudflareToken === undefined) {
    throw new Error(`the Cloudflare token is not set: put an API token with Account > Cloudflare Pages > Edit in the ${config.cloudflareTokenEnv} environment variable`)
  }
  let accountId = config.accountId === '' ? await secret('CLOUDFLARE_ACCOUNT_ID', environment.env, environment.run, environment.platform) : config.accountId
  if (accountId === undefined) {
    const [only, ...others] = await new Cloudflare(environment.fetch, cloudflareToken, '').accounts()
    if (only === undefined || others.length > 0) {
      const visible = String(others.length + (only === undefined ? 0 : 1))
      throw new Error(`the Cloudflare account is ambiguous (${visible} visible to the token): set the accountId setting or CLOUDFLARE_ACCOUNT_ID`)
    }
    accountId = only.id
  }
  return new Sites(
    { zone: config.zone, projectPrefix: config.projectPrefix, ttl: config.ttl, noindex: config.noindex },
    new Desec(environment.fetch, desecToken, config.zone),
    new Cloudflare(environment.fetch, cloudflareToken, accountId),
    probe,
    async (ms) => { await new Promise((resolve) => { setTimeout(resolve, ms) }) },
  )
}

/**
 * Register the `site` tool. Credentials are read at the first call, so a token
 * set after the Host started is picked up, and a failure is retried next call.
 * @param ctx - the plugin context.
 * @param config - the plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  let pending: Promise<Sites> | undefined
  const sites = async (): Promise<Sites> => {
    pending ??= createSites(config, { env: process.env, platform: process.platform, fetch: globalThis.fetch.bind(globalThis), run })
    try {
      return await pending
    } catch (error: unknown) {
      pending = undefined
      throw error
    }
  }
  ctx.effect(() => ctx.tools.register(siteTool({ sites, readFolder: readSiteFolder, zone: config.zone })), 'tool-sites: site')
}
