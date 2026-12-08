/**
 * `dsh-web-search-searxng`: registers a SearXNG-backed `WebSearchProvider` with the web seam (`ctx.web`).
 * The bundle patch (`cordis.patch.yml`) selects it for the `web_search` tool, so searches go to the
 * configured SearXNG instance instead of a paid search API.
 * @module dsh-web-search-searxng
 */

import Schema from '@deepseek-ai/schemastery'
import { SearxngSearchProvider } from './provider.js'

export { SEARXNG_PROVIDER_ID, SearxngSearchProvider, mapResponse, mapResult } from './provider.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-searxng'

/** The web seam this provider registers into. */
export const inject = ['web']

/**
 * Plugin config.
 * @typedef {object} Config
 * @property {string} baseURL - Instance root such as `https://search.example.com`; `/search` is appended.
 * @property {number} timeoutMs - Per-search time limit in milliseconds.
 * @property {string} [categories] - SearXNG `categories` parameter, comma separated.
 * @property {string} [engines] - SearXNG `engines` parameter, comma separated.
 * @property {string} [language] - SearXNG `language` parameter, such as `en` or `all`.
 * @property {0 | 1 | 2} [safesearch] - SearXNG `safesearch` level; absent leaves the instance default.
 */

/** Config schema; the loader validates `cordis.yml` against it and fills the defaults. */
export const Config = Schema.object({
  baseURL: Schema.string().required(),
  timeoutMs: Schema.number().step(1).min(1).default(15000),
  categories: Schema.string(),
  engines: Schema.string(),
  language: Schema.string(),
  safesearch: Schema.union([0, 1, 2]),
})

/**
 * Register the SearXNG search provider with `ctx.web`.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context; `ctx.web` is ready before this runs.
 * @param {Config} config - the validated plugin config.
 */
export function apply(ctx, config) {
  ctx.web.registerSearchProvider(new SearxngSearchProvider(config))
}
