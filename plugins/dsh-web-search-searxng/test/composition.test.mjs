import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as plugin from '../src/index.js'

/** The plugin as the loader sees it: mounted on a real web service, selected the way the bundle patch selects it. */
describe('mounted on ctx.web', () => {
  /** @type {import('node:http').Server} */ let server
  let base = ''
  before(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ results: Array.from({ length: 6 }, (_, i) => ({ url: `https://r${String(i)}.test/`, title: `R${String(i)}`, content: `c${String(i)}` })) }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => { resolve(undefined) }))
    base = `http://127.0.0.1:${String(/** @type {import('node:net').AddressInfo} */ (server.address()).port)}`
  })
  after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(() => { resolve(undefined) })) })

  async function mount(/** @type {object} */ web, /** @type {object} */ config) {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, web)
    await ctx.plugin(plugin, plugin.Config(config))
    return ctx
  }

  it('is the provider web_search reaches when the web row names it, and the web service applies maxResults', async () => {
    const ctx = await mount({ searchProvider: plugin.SEARXNG_PROVIDER_ID }, { baseURL: base })
    const result = await ctx.web.search({ query: 'q', maxResults: 3 })
    assert.deepEqual(result.sources.map(source => source.title), ['R0', 'R1', 'R2'])
    assert.equal(result.truncated, true)
    assert.equal(await ctx.web.searchReady(), true)
  })

  it('is the only usable search provider, so it also wins without a named selection', async () => {
    const ctx = await mount({}, { baseURL: base })
    assert.equal((await ctx.web.search({ query: 'q' })).sources.length, 6)
  })

  it('fails with the web service\'s unavailable error when the URL is unusable', async () => {
    const ctx = await mount({ searchProvider: plugin.SEARXNG_PROVIDER_ID }, { baseURL: 'not a url' })
    await assert.rejects(ctx.web.search({ query: 'q' }), { code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' })
  })

  it('leaves the registry when the plugin is disposed', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { searchProvider: plugin.SEARXNG_PROVIDER_ID })
    const fiber = await ctx.plugin(plugin, plugin.Config({ baseURL: base }))
    await fiber.dispose()
    await assert.rejects(ctx.web.search({ query: 'q' }), { code: 'WEB_PROVIDER_CONFIGURED_MISSING' })
  })
})

describe('Config schema', () => {
  it('requires baseURL and defaults the time limit', () => {
    assert.throws(() => plugin.Config({}))
    assert.equal(plugin.Config({ baseURL: 'https://s.test' }).timeoutMs, 15000)
  })
  it('rejects a bad safesearch level or time limit', () => {
    assert.throws(() => plugin.Config({ baseURL: 'https://s.test', safesearch: 3 }))
    assert.throws(() => plugin.Config({ baseURL: 'https://s.test', timeoutMs: 0 }))
  })
  it('follows the function-plugin form: named exports, no default export', () => {
    assert.equal(plugin.name, 'web-search-searxng')
    assert.deepEqual(plugin.inject, ['web'])
    assert.equal('default' in plugin, false)
  })
})
