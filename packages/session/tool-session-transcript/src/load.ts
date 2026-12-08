/**
 * Read a session's complete event log, live or stored, and fold it into the views the tools share.
 * @module @deepseek-ai/dsh-tool-session-transcript/load
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { buildTurns, foldSurface, titleOf, toolNameIndex } from './model.ts'
import type { SurfaceFold, TurnSummary } from './model.ts'

/** One session log with its derived views. */
export interface SessionLog {
  readonly header: SessionHeader
  /** Whether the session is loaded in this process, so the log may still grow. */
  readonly live: boolean
  readonly events: readonly SessionEvent[]
  /** Number of leading events inherited from a fork parent. */
  readonly inheritedEventCount: number
  readonly surface: SurfaceFold
  readonly turns: readonly TurnSummary[]
  readonly toolNames: ReadonlyMap<string, string>
  readonly title: string | undefined
}

/** Loader settings. */
export interface LoaderOptions {
  /** Seconds a stored (not live) session's folded log is reused. 0 disables the cache. */
  readonly cacheSeconds: number
}

/** Reads and caches session logs for one plugin instance. */
export interface LogLoader {
  /**
   * Load one session by its exact id.
   * @param id - session id.
   * @param signal - cancellation.
   * @returns the log and its derived views.
   */
  load(id: SessionId, signal: AbortSignal): Promise<SessionLog>
  /**
   * Resolve a caller-supplied reference to a session id: an exact id, or a unique id prefix.
   * @param reference - id or id prefix.
   * @param signal - cancellation.
   * @returns the full session id.
   * @throws ToolArgsError when nothing or several sessions match.
   */
  resolve(reference: string, signal: AbortSignal): Promise<SessionId>
}

/** Build the derived views of a raw log. */
export function analyze(
  header: SessionHeader,
  events: readonly SessionEvent[],
  inheritedEventCount: number,
  live: boolean,
): SessionLog {
  return {
    header,
    live,
    events,
    inheritedEventCount,
    surface: foldSurface(events),
    turns: buildTurns(events),
    toolNames: toolNameIndex(events),
    title: titleOf(events),
  }
}

const CACHE_ENTRIES = 3

/**
 * Create a loader over the session services of a context.
 *
 * A live session is always read fresh, because the caller may be reading the log it is writing.
 * Stored sessions are validated and decoded from disk, so their folded form is kept briefly.
 * @param ctx - context providing `sessions` and `sessionQuery`.
 * @param options - cache settings.
 * @returns the loader.
 */
export function createLogLoader(ctx: Context, options: LoaderOptions): LogLoader {
  const cache = new Map<string, { at: number; log: SessionLog }>()
  return {
    async load(id, signal) {
      signal.throwIfAborted()
      const live = ctx.sessions.get(id)
      if (live !== undefined) {
        const events = await live.readEvents()
        signal.throwIfAborted()
        return analyze(live.header, events, Number(live.inheritedEventCount), true)
      }
      const hit = cache.get(id)
      if (hit !== undefined && Date.now() - hit.at < options.cacheSeconds * 1000) return hit.log
      const stored = await ctx.sessionQuery.readSession(id)
      signal.throwIfAborted()
      const log = analyze(stored.session, stored.events, Number(stored.inheritedEventCount), false)
      if (options.cacheSeconds > 0) {
        cache.delete(id)
        cache.set(id, { at: Date.now(), log })
        for (const key of cache.keys()) {
          if (cache.size <= CACHE_ENTRIES) break
          cache.delete(key)
        }
      }
      return log
    },
    async resolve(reference, signal) {
      const wanted = reference.trim()
      if (wanted.length === 0) throw new ToolArgsError(['session_id must not be blank'])
      const exact = brandString<SessionId>(wanted)
      if (ctx.sessions.get(exact) !== undefined) return exact
      const records = await ctx.sessionQuery.listSessions(signal)
      if (records.some(record => record.header.id === exact)) return exact
      const lower = wanted.toLowerCase()
      const matches = records.filter(record => String(record.header.id).toLowerCase().startsWith(lower))
      if (matches.length === 1) return matches[0]!.header.id
      if (matches.length === 0) {
        throw new ToolArgsError([`no session has id "${wanted}"; session_find lists sessions and their ids`])
      }
      throw new ToolArgsError([
        `"${wanted}" matches ${matches.length} sessions: ${matches.slice(0, 6).map(record => record.header.id).join(', ')}; give more of the id`,
      ])
    },
  }
}
