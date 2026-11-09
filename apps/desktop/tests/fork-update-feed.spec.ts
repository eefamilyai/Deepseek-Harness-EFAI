/**
 * The update feed the fork's unsigned Windows installer embeds, and its place in the electron-builder
 * configuration: without it an unsigned build has no `app-update.yml` and the app never checks for updates.
 */
import { describe, expect, it } from 'vitest'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'
import { FORK_UPDATE_FEED_ENV, FORK_UPDATE_FEED_URL, resolveForkUpdateFeed } from '../scripts/fork-update-feed.mjs'

const POLICY = {
  DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
  DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
}

describe('resolveForkUpdateFeed', () => {
  it('defaults to the fork repository release feed on Windows', () => {
    expect(resolveForkUpdateFeed({}, 'win32')).toEqual({ url: FORK_UPDATE_FEED_URL, channel: 'nightly' })
    expect(FORK_UPDATE_FEED_URL).toMatch(/^https:\/\/github\.com\/.+\/releases\/latest\/download\/$/u)
  })

  it('has no feed for other platforms or when switched off', () => {
    expect(resolveForkUpdateFeed({}, 'darwin')).toBeUndefined()
    expect(resolveForkUpdateFeed({ [FORK_UPDATE_FEED_ENV]: 'off' }, 'win32')).toBeUndefined()
  })

  it('accepts an HTTPS override and ends it with a slash', () => {
    expect(resolveForkUpdateFeed({ [FORK_UPDATE_FEED_ENV]: 'https://updates.example.com/dsh' }, 'win32'))
      .toEqual({ url: 'https://updates.example.com/dsh/', channel: 'nightly' })
  })

  it.each(['not a url', 'http://updates.example.com/', 'https://user:pass@updates.example.com/', 'https://updates.example.com/?x=1'])(
    'rejects %s', (value) => {
      expect(() => resolveForkUpdateFeed({ [FORK_UPDATE_FEED_ENV]: value }, 'win32')).toThrow(FORK_UPDATE_FEED_ENV)
    })
})

describe('the unsigned Windows configuration', () => {
  const unsigned = { ...POLICY, DSH_DESKTOP_UNSIGNED: '1', DSH_DESKTOP_APP_ID: 'com.example.fixture' }

  it('embeds the fork feed so the packaged app can update itself', () => {
    const config = createElectronBuilderConfig(unsigned, 'win32', 'x64')
    expect(config.publish).toEqual([{ provider: 'generic', url: FORK_UPDATE_FEED_URL, channel: 'nightly' }])
  })

  it('embeds no update source when the feed is switched off', () => {
    const config = createElectronBuilderConfig({ ...unsigned, [FORK_UPDATE_FEED_ENV]: 'off' }, 'win32', 'x64')
    expect(config.publish).toBeNull()
  })
})
