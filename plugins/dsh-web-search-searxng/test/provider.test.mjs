import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'
import { SearxngSearchProvider, mapResponse, mapResult } from '../src/index.js'

/** A trimmed copy of a real answer from search.reggilion.com for `q=test`. */
const REAL = {
  query: 'test',
  results: [
    { url: 'https://en.wikipedia.org/wiki/Test', title: 'Test - Wikipedia', content: 'Look up test, testing, Test, or TEST in Wiktionary.', engine: 'wikipedia', publishedDate: null, positions: [1, 4, 7], score: 4.17 },
    { url: 'https://www.speedtest.net/', title: 'Speedtest by Ookla - The Global Broadband Speed Test', content: 'Apps ... Speedtest is better with the app.', publishedDate: null },
    { url: 'https://www.merriam-webster.com/dictionary/test', title: 'TEST Definition & Meaning - Merriam-Webster', content: 'a means of testing', publishedDate: '2026-11-03T06:33:26' },
    { url: 'https://www.youtube.com/watch?v=q0zaEGbs-cE', title: 'What is a Test? - YouTube', content: '', iframe_src: 'https://www.youtube-nocookie.com/embed/q0zaEGbs-cE', template: 'videos.html' },
  ],
  answers: [],
  infoboxes: [{ infobox: 'Test', content: 'family name' }],
  unresponsive_engines: [['duckduckgo', 'CAPTCHA']],
}

describe('result mapping', () => {
  it('maps a result to url, title, snippet and publishedAt', () => {
    assert.deepEqual(mapResult(REAL.results[2]), {
      url: 'https://www.merriam-webster.com/dictionary/test',
      title: 'TEST Definition & Meaning - Merriam-Webster',
      snippet: 'a means of testing',
      publishedAt: '2026-11-03T06:33:26',
    })
  })

  it('omits empty and null optional fields', () => {
    assert.deepEqual(mapResult(REAL.results[0]), { url: 'https://en.wikipedia.org/wiki/Test', title: 'Test - Wikipedia', snippet: 'Look up test, testing, Test, or TEST in Wiktionary.' })
    assert.deepEqual(mapResult(REAL.results[3]), { url: 'https://www.youtube.com/watch?v=q0zaEGbs-cE', title: 'What is a Test? - YouTube' })
  })

  it('drops entries without an http(s) url', () => {
    for (const entry of [null, 'x', {}, { url: 5 }, { url: 'not a url' }, { url: 'javascript:alert(1)' }, { url: 'ftp://a.test/x' }]) {
      assert.equal(mapResult(entry), undefined)
    }
  })

  it('maps a whole response, keeping order and the first of repeated urls', () => {
    const result = mapResponse({ results: [{ url: 'https://a.test', title: 'first' }, { url: 'https://b.test' }, { url: 'https://a.test', title: 'again' }] })
    assert.deepEqual(result, { sources: [{ url: 'https://a.test', title: 'first' }, { url: 'https://b.test' }], truncated: false })
  })

  it('maps instant answers to content, from strings or answer objects', () => {
    assert.equal(mapResponse({ results: [], answers: ['4', { answer: '  five ', url: 'x' }, { answer: '' }, 7] }).content, '4\nfive')
    assert.equal('content' in mapResponse({ results: [{ url: 'https://a.test' }], answers: [] }), false)
  })

  it('accepts the real response and ignores the infobox', () => {
    const result = mapResponse(REAL)
    assert.equal(result.sources.length, 4)
    assert.equal(result.content, undefined)
  })

  it('rejects a body with no results list', () => {
    for (const body of [null, 'x', [], {}, { results: 'x' }, { message: 'nope' }]) {
      assert.throws(() => mapResponse(body), { code: 'WEB_PROVIDER_ERROR' })
    }
  })

  it('reports unresponsive engines instead of "no results" when nothing came back', () => {
    assert.throws(
      () => mapResponse({ results: [], unresponsive_engines: [['duckduckgo', 'CAPTCHA'], ['brave', ''], 3] }),
      { code: 'WEB_PROVIDER_ERROR', message: /duckduckgo \(CAPTCHA\), brave/ },
    )
    assert.deepEqual(mapResponse({ results: [], unresponsive_engines: [] }).sources, [])
  })
})

describe('against an instance', () => {
  /** @type {import('node:http').Server} */ let server
  let base = ''
  /** Last request the instance saw. */
  let seen = { url: '', headers: /** @type {Record<string, unknown>} */ ({}) }
  /** What the instance answers next. */
  let reply = (/** @type {import('node:http').ServerResponse} */ response) => { response.end('{}') }

  before(async () => {
    server = createServer((request, response) => {
      seen = { url: request.url ?? '', headers: request.headers }
      reply(response)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => { resolve(undefined) }))
    base = `http://127.0.0.1:${String(/** @type {import('node:net').AddressInfo} */ (server.address()).port)}`
  })
  after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(() => { resolve(undefined) })) })

  const provider = (/** @type {object} */ extra = {}) => new SearxngSearchProvider({ baseURL: base, timeoutMs: 2000, ...extra })
  const json = (/** @type {unknown} */ body, status = 200) => (/** @type {import('node:http').ServerResponse} */ response) => {
    response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body))
  }

  it('sends q and format=json to /search and returns the mapped sources', async () => {
    reply = json(REAL)
    const result = await provider().search({ query: 'hello world & more' })
    const url = new URL(seen.url, base)
    assert.equal(url.pathname, '/search')
    assert.equal(url.searchParams.get('q'), 'hello world & more')
    assert.equal(url.searchParams.get('format'), 'json')
    assert.match(String(seen.headers['user-agent']), /^deepseek-harness-searxng\//)
    assert.equal(seen.headers.accept, 'application/json')
    assert.equal(result.sources.length, 4)
  })

  it('adds only the parameters that are configured', async () => {
    reply = json({ results: [] })
    await provider({ categories: 'general,news', engines: 'brave', language: 'en', safesearch: 0 }).search({ query: 'x' })
    const url = new URL(seen.url, base)
    assert.deepEqual([...url.searchParams.keys()].sort(), ['categories', 'engines', 'format', 'language', 'q', 'safesearch'])
    assert.equal(url.searchParams.get('safesearch'), '0')
    await provider().search({ query: 'x' })
    assert.deepEqual([...new URL(seen.url, base).searchParams.keys()].sort(), ['format', 'q'])
  })

  it('keeps a base URL path prefix', async () => {
    reply = json({ results: [] })
    await provider({ baseURL: `${base}/searx` }).search({ query: 'x' })
    assert.equal(new URL(seen.url, base).pathname, '/searx/search')
  })

  it('explains HTTP 403 as a disabled json format, and 429 as rate limiting', async () => {
    reply = (response) => { response.writeHead(403); response.end('<html>Forbidden</html>') }
    await assert.rejects(provider().search({ query: 'x' }), { code: 'WEB_PROVIDER_ERROR', message: /HTTP 403.*format=json/ })
    reply = (response) => { response.writeHead(429); response.end() }
    await assert.rejects(provider().search({ query: 'x' }), { code: 'WEB_PROVIDER_ERROR', message: /rate limited/ })
    reply = (response) => { response.writeHead(502); response.end() }
    await assert.rejects(provider().search({ query: 'x' }), { code: 'WEB_PROVIDER_ERROR', message: /HTTP 502/ })
  })

  it('fails on an HTML body and on a redirect', async () => {
    reply = (response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<html>hi</html>') }
    await assert.rejects(provider().search({ query: 'x' }), { code: 'WEB_PROVIDER_ERROR', message: /unreadable body/ })
    reply = (response) => { response.writeHead(302, { location: `${base}/elsewhere` }); response.end() }
    await assert.rejects(provider().search({ query: 'x' }), { code: 'WEB_PROVIDER_ERROR' })
  })

  it('fails when the instance is not listening', async () => {
    await assert.rejects(provider({ baseURL: 'http://127.0.0.1:1' }).search({ query: 'x' }), { code: 'WEB_PROVIDER_ERROR', message: /request failed/ })
  })

  it('times out as a provider error', async () => {
    reply = () => { /* never answers */ }
    await assert.rejects(provider({ timeoutMs: 100 }).search({ query: 'x' }), { code: 'WEB_PROVIDER_ERROR', message: /timed out after 100 ms/ })
  })

  it('reports caller cancellation as WEB_ABORTED', async () => {
    reply = () => { /* never answers */ }
    const controller = new AbortController()
    const pending = provider().search({ query: 'x' }, controller.signal)
    setTimeout(() => { controller.abort() }, 50)
    await assert.rejects(pending, { code: 'WEB_ABORTED' })
    await assert.rejects(provider().search({ query: 'x' }, AbortSignal.abort()), { code: 'WEB_ABORTED' })
  })
})

describe('availability', () => {
  const ok = { baseURL: 'https://search.example.com', timeoutMs: 1000 }
  it('is available for a valid configuration', () => {
    assert.equal(new SearxngSearchProvider(ok).available(), true)
    assert.equal(new SearxngSearchProvider({ ...ok, safesearch: 2 }).available(), true)
  })
  it('is unavailable for an unusable URL, timeout or safesearch level', () => {
    for (const bad of [{ baseURL: '' }, { baseURL: 'not a url' }, { baseURL: 'file:///x' }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { safesearch: 3 }]) {
      assert.equal(new SearxngSearchProvider({ ...ok, ...bad }).available(), false)
    }
  })
})
