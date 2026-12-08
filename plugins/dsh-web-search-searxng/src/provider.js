/**
 * `SearxngSearchProvider`: a `WebSearchProvider` that queries a SearXNG instance's JSON API
 * (`GET /search?q=…&format=json`).
 *
 * Mapping: `title`, `url`, and `content` become `title`, `url`, and `snippet`; `publishedDate`
 * becomes `publishedAt`; entries without a usable URL are dropped and repeated URLs keep their first
 * entry. SearXNG's instant `answers` become the result `content`.
 *
 * The instance must allow the JSON format (`search.formats` in its `settings.yml`); without it SearXNG
 * answers HTTP 403, which this provider reports with that hint.
 * @module dsh-web-search-searxng/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'

/** @typedef {import('@deepseek-ai/dsh-web').WebSearchProvider} WebSearchProvider */
/** @typedef {import('@deepseek-ai/dsh-web').WebSearchRequest} WebSearchRequest */
/** @typedef {import('@deepseek-ai/dsh-web').WebSearchResult} WebSearchResult */
/** @typedef {import('@deepseek-ai/dsh-web').WebSearchSource} WebSearchSource */

/**
 * Resolved provider options.
 * @typedef {object} SearxngSearchProviderOptions
 * @property {string} baseURL - Instance root such as `https://search.example.com`; `/search` is appended.
 * @property {number} timeoutMs - Per-search time limit in milliseconds.
 * @property {string} [categories] - SearXNG `categories` parameter, comma separated.
 * @property {string} [engines] - SearXNG `engines` parameter, comma separated.
 * @property {string} [language] - SearXNG `language` parameter, such as `en` or `all`.
 * @property {0 | 1 | 2} [safesearch] - SearXNG `safesearch` level; absent leaves the instance default.
 */

/** Stable id this provider registers under; the `web` row's `searchProvider` names it. */
export const SEARXNG_PROVIDER_ID = 'searxng'

/** Attribution header sent on every request. */
const USER_AGENT = 'deepseek-harness-searxng/0.1.0'

/**
 * Map one SearXNG result entry to a normalized source.
 * @param {unknown} entry - one element of the response's `results`.
 * @returns {WebSearchSource | undefined} The source, or undefined when the entry has no usable http(s) URL.
 */
export function mapResult(entry) {
  if (typeof entry !== 'object' || entry === null) return undefined
  const { url, title, content, publishedDate } = /** @type {Record<string, unknown>} */ (entry)
  if (typeof url !== 'string' || !isHttpUrl(url)) return undefined
  const snippet = typeof content === 'string' ? content.trim() : ''
  return {
    url,
    ...typeof title === 'string' && title.trim().length > 0 ? { title: title.trim() } : {},
    ...snippet.length > 0 ? { snippet } : {},
    ...typeof publishedDate === 'string' && publishedDate.length > 0 ? { publishedAt: publishedDate } : {},
  }
}

/**
 * Collect SearXNG's instant answers into one text, one answer per line.
 * @param {unknown} answers - the response's `answers`: strings in older SearXNG, `{ answer }` objects in newer.
 * @returns {string | undefined} The answers, or undefined when there are none.
 */
function answerText(answers) {
  if (!Array.isArray(answers)) return undefined
  const lines = answers.flatMap((answer) => {
    const text = typeof answer === 'string' ? answer : (answer?.answer ?? '')
    return typeof text === 'string' && text.trim().length > 0 ? [text.trim()] : []
  })
  return lines.length > 0 ? lines.join('\n') : undefined
}

/**
 * Describe the engines SearXNG reports as unresponsive, such as `duckduckgo (CAPTCHA)`.
 * @param {unknown} engines - the response's `unresponsive_engines`: `[name, reason]` pairs.
 * @returns {string[]} One label per engine.
 */
function unresponsiveEngines(engines) {
  if (!Array.isArray(engines)) return []
  return engines.flatMap((engine) => {
    if (!Array.isArray(engine) || typeof engine[0] !== 'string') return []
    return [typeof engine[1] === 'string' && engine[1].length > 0 ? `${engine[0]} (${engine[1]})` : engine[0]]
  })
}

/**
 * Map a parsed SearXNG response to a normalized search result.
 * @param {unknown} payload - the parsed `format=json` body.
 * @returns {WebSearchResult} The result. `truncated` is false: the web service owns the `maxResults` cut.
 * @throws {WebError} `WEB_PROVIDER_ERROR` when the body has no `results` array, or when no result and no answer
 *   came back while engines reported failures, so a failed search is not read as "no results".
 */
export function mapResponse(payload) {
  if (typeof payload !== 'object' || payload === null || !Array.isArray(/** @type {{ results?: unknown }} */ (payload).results)) {
    throw new WebError('SearXNG returned a body without a results list', 'WEB_PROVIDER_ERROR')
  }
  const body = /** @type {Record<string, unknown>} */ (payload)
  const seen = new Set()
  /** @type {WebSearchSource[]} */
  const sources = []
  for (const entry of /** @type {unknown[]} */ (body.results)) {
    const source = mapResult(entry)
    if (source === undefined || seen.has(source.url)) continue
    seen.add(source.url)
    sources.push(source)
  }
  const content = answerText(body.answers)
  if (sources.length === 0 && content === undefined) {
    const failed = unresponsiveEngines(body.unresponsive_engines)
    if (failed.length > 0) {
      throw new WebError(`SearXNG found nothing and these engines did not respond: ${failed.join(', ')}`, 'WEB_PROVIDER_ERROR')
    }
  }
  return { ...content !== undefined ? { content } : {}, sources, truncated: false }
}

/** The SearXNG-backed search provider. HTTP redirects fail as `WEB_PROVIDER_ERROR`. */
export class SearxngSearchProvider {
  /** @type {string} */
  id = SEARXNG_PROVIDER_ID

  /** @param {SearxngSearchProviderOptions} options - resolved options. */
  constructor(options) {
    this.options = options
  }

  /** @returns {boolean} Whether the options can produce a request; makes no network call. */
  available() {
    const { baseURL, timeoutMs, safesearch } = this.options
    return isHttpUrl(baseURL)
      && Number.isInteger(timeoutMs) && timeoutMs > 0
      && (safesearch === undefined || safesearch === 0 || safesearch === 1 || safesearch === 2)
  }

  /**
   * Build the request URL for one query.
   * @param {string} query - the search text.
   * @returns {URL} The `/search` URL with the configured parameters.
   */
  searchUrl(query) {
    const { baseURL, categories, engines, language, safesearch } = this.options
    const url = new URL('search', baseURL.endsWith('/') ? baseURL : `${baseURL}/`)
    url.searchParams.set('q', query)
    url.searchParams.set('format', 'json')
    if (categories !== undefined && categories !== '') url.searchParams.set('categories', categories)
    if (engines !== undefined && engines !== '') url.searchParams.set('engines', engines)
    if (language !== undefined && language !== '') url.searchParams.set('language', language)
    if (safesearch !== undefined) url.searchParams.set('safesearch', String(safesearch))
    return url
  }

  /**
   * Run one search. The instance has no result-count parameter, so every returned result is passed on and the
   * web service cuts to `request.maxResults` and flags the cut.
   * @param {WebSearchRequest} request - the query.
   * @param {AbortSignal} [signal] - caller cancellation.
   * @returns {Promise<WebSearchResult>} The mapped results.
   * @throws {WebError} `WEB_ABORTED` on caller cancellation, otherwise `WEB_PROVIDER_ERROR`.
   */
  async search(request, signal) {
    const { timeoutMs } = this.options
    const deadline = AbortSignal.timeout(timeoutMs)
    const combined = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
    let response
    try {
      response = await fetch(this.searchUrl(request.query), {
        redirect: 'error',
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: combined,
      })
    } catch (error) {
      throw failure('request failed', error, signal, timeoutMs)
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new WebError(httpMessage(response.status), 'WEB_PROVIDER_ERROR')
    }
    let payload
    try {
      payload = await response.json()
    } catch (error) {
      throw failure('returned an unreadable body', error, signal, timeoutMs)
    }
    return mapResponse(payload)
  }
}

/**
 * Message for a non-2xx answer.
 * @param {number} status - the HTTP status.
 * @returns {string} The message, with the usual cause for the statuses a SearXNG instance sends.
 */
function httpMessage(status) {
  if (status === 403) return 'SearXNG refused the request (HTTP 403); the instance probably does not allow format=json (search.formats in its settings.yml)'
  if (status === 429) return 'SearXNG rate limited the request (HTTP 429)'
  return `SearXNG error (HTTP ${String(status)})`
}

/**
 * Classify a failed request or body read.
 * @param {string} what - what failed, for the message.
 * @param {unknown} error - the rejection.
 * @param {AbortSignal | undefined} signal - the caller's signal.
 * @param {number} timeoutMs - the configured time limit.
 * @returns {WebError} `WEB_ABORTED` when the caller cancelled, otherwise `WEB_PROVIDER_ERROR`.
 */
function failure(what, error, signal, timeoutMs) {
  if (signal?.aborted === true) return new WebError('SearXNG search aborted', 'WEB_ABORTED', { cause: error })
  if (error instanceof Error && error.name === 'TimeoutError') {
    return new WebError(`SearXNG search timed out after ${String(timeoutMs)} ms`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : ''
  const message = error instanceof Error ? error.message : String(error)
  return new WebError(`SearXNG search ${what}: ${message}${cause}`, 'WEB_PROVIDER_ERROR', { cause: error })
}

/**
 * @param {string} value - a candidate URL.
 * @returns {boolean} Whether it is an absolute http or https URL.
 */
function isHttpUrl(value) {
  if (!URL.canParse(value)) return false
  const { protocol } = new URL(value)
  return protocol === 'http:' || protocol === 'https:'
}
