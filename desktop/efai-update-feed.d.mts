/** Environment variable that overrides the feed base URL, or turns the feed off with `off`. */
export const EFAI_UPDATE_FEED_ENV: 'DSH_DESKTOP_UPDATE_FEED_URL'

/** Feed base of this repository's GitHub repository: the assets of its newest non-prerelease release. */
export const EFAI_UPDATE_FEED_URL: string

/**
 * Resolve the update feed an unsigned build embeds.
 * @param env - Packaging environment.
 * @param platform - Target platform.
 * @returns The generic-provider feed, or undefined for a non-Windows target or `off`.
 */
export function resolveEfaiUpdateFeed(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { url: string; channel: 'nightly' } | undefined
