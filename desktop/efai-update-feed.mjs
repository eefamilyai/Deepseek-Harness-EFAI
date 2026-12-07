/**
 * Update feed of this repository's unsigned Windows installer.
 *
 * Upstream builds an update feed only for a signed package, whose files are published to its own
 * download origin. This repository ships the unsigned installer as a GitHub release, so an unsigned build has
 * no `app-update.yml`, `DesktopUpdateCoordinator` is disabled, and an installed app never looks for a
 * newer version. This module names the feed an unsigned Windows build embeds instead.
 *
 * The feed is the `nightly.yml` that electron-builder writes beside the installer, served from the
 * GitHub release marked "Latest": `releases/latest/download/<file>` redirects to that release's asset,
 * so `nightly.yml`, the installer, and its blockmap resolve against one release without a per-version URL.
 */

/** Environment variable that overrides the feed base URL, or turns the feed off with `off`. */
export const EFAI_UPDATE_FEED_ENV = 'DSH_DESKTOP_UPDATE_FEED_URL'

/** Feed base of this repository's GitHub repository: the assets of its newest non-prerelease release. */
export const EFAI_UPDATE_FEED_URL = 'https://github.com/eefamilyai/Deepseek-Harness-EFAI/releases/latest/download/'

/**
 * Resolve the update feed an unsigned build embeds.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {NodeJS.Platform} platform - Target platform.
 * @returns {{ url: string, channel: 'nightly' } | undefined} The generic-provider feed, or undefined for a non-Windows target or `off`.
 * @throws {Error} When the override is not an absolute HTTPS URL.
 */
export function resolveEfaiUpdateFeed(env, platform) {
  if (platform !== 'win32') return undefined
  const value = env[EFAI_UPDATE_FEED_ENV]?.trim()
  if (value === 'off') return undefined
  if (value === undefined || value === '') return { url: EFAI_UPDATE_FEED_URL, channel: 'nightly' }
  let parsed
  try {
    parsed = new URL(value)
  }
  catch {
    throw new Error(`desktop package: ${EFAI_UPDATE_FEED_ENV} must be an absolute HTTPS URL or "off"`)
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`desktop package: ${EFAI_UPDATE_FEED_ENV} must be an HTTPS URL without credentials, query, or fragment`)
  }
  return { url: parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`, channel: 'nightly' }
}
