/**
 * The set of sessions a session can address: listing, matching and resolving a reference.
 * @module @deepseek-ai/dsh-tool-session-link/directory
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-title'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workspace'

/** `running`/`idle` sessions are loaded; a `dormant` one is only on disk and wakes when messaged. */
export type SessionState = 'running' | 'idle' | 'dormant'

/** One session as the link tools see it. */
export interface Entry {
  readonly id: SessionId
  /** Latest title, when one is known without reading the log. */
  readonly title: string | undefined
  readonly cwd: string | undefined
  readonly createdAt: number
  /** Latest human prompt time, else creation time. */
  readonly lastActiveAt: number
  readonly state: SessionState
  readonly archived: boolean
  /** `subagent` and `side` sessions are not ordinary conversations. */
  readonly origin: SessionHeader['origin']
}

function metadataOf(
  ctx: Context,
  header: SessionHeader,
): { title: string | undefined; lastPromptAt: number | null } {
  const live = ctx.sessions.get(header.id)
  if (live !== undefined) {
    const snapshot = ctx.sessionProjections.getProjections(live, ['title'])
    return {
      title: 'error' in snapshot ? undefined : snapshot.values.title ?? undefined,
      lastPromptAt: ctx.sessionQuery.getListMetadata(live).lastPromptAt,
    }
  }
  const snapshot = ctx.sessionProjections.getProjectionsFromCache(header, ['title', 'sessionListMetadata'])
    ?? ctx.sessionProjections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })
  return {
    title: snapshot?.values.title ?? undefined,
    lastPromptAt: snapshot?.values.sessionListMetadata?.lastPromptAt ?? null,
  }
}

/**
 * List every session known to the runtime without opening any stored log.
 * @param ctx - context providing session, agent, workspace and projection services.
 * @param signal - cancellation.
 * @returns entries, most recently active first.
 */
export async function listEntries(ctx: Context, signal: AbortSignal): Promise<Entry[]> {
  const records = await ctx.sessionQuery.listSessions(signal)
  signal.throwIfAborted()
  const archived = new Set<string>(ctx.workspaceRegistry.archivedSessionIds)
  const entries = records.map((record): Entry => {
    const header = record.header
    const metadata = metadataOf(ctx, header)
    const live = ctx.sessions.get(header.id)
    return {
      id: header.id,
      title: metadata.title,
      cwd: header.cwd,
      createdAt: header.createdAt,
      lastActiveAt: Math.max(header.createdAt, metadata.lastPromptAt ?? 0),
      state: live === undefined ? 'dormant' : ctx.agents.get(header.id)?.status ?? 'idle',
      archived: archived.has(header.id),
      origin: header.origin,
    }
  })
  return entries.sort((left, right) => right.lastActiveAt - left.lastActiveAt || (left.id < right.id ? -1 : 1))
}

/**
 * Whether an entry matches every word of a query, case-insensitively, in its title, id or directory.
 * @param entry - session entry.
 * @param query - whitespace-separated words; an empty query matches everything.
 * @returns whether all words occur.
 */
export function matchesQuery(entry: Entry, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(word => word.length > 0)
  if (words.length === 0) return true
  const haystack = `${entry.title ?? ''} ${entry.id} ${entry.cwd ?? ''}`.toLowerCase()
  return words.every(word => haystack.includes(word))
}

/** One-line description of an entry for lists and error messages. */
export function describeEntry(entry: Entry, selfId?: SessionId): string {
  const title = entry.title === undefined ? '(untitled)' : `"${entry.title.replace(/\s+/g, ' ').slice(0, 80)}"`
  const flags = [
    entry.state,
    entry.archived ? 'archived' : undefined,
    entry.origin,
    entry.id === selfId ? 'this is you' : undefined,
  ].filter(flag => flag !== undefined).join(', ')
  return `${entry.id}  ${title}  [${flags}]${entry.cwd === undefined ? '' : `  ${entry.cwd}`}`
}

/**
 * Resolve what a caller wrote to one session.
 *
 * Tries, in order: an exact id; a unique id prefix of four or more characters; an exact title; a
 * unique match of all words in titles, ids and directories among ordinary, unarchived sessions
 * other than the caller.
 * @param entries - result of {@link listEntries}.
 * @param reference - id, id prefix, title or title fragment.
 * @param selfId - the caller's own session, dropped from ambiguous matches.
 * @returns the single matching entry.
 * @throws ToolArgsError when nothing or several sessions match, naming the candidates.
 */
export function resolveTarget(entries: readonly Entry[], reference: string, selfId: SessionId | undefined): Entry {
  const wanted = reference.trim()
  if (wanted.length === 0) throw new ToolArgsError(['the session reference must not be blank'])
  const exact = entries.find(entry => entry.id === wanted)
  if (exact !== undefined) return exact
  const lower = wanted.toLowerCase()
  if (wanted.length >= 4) {
    const byPrefix = entries.filter(entry => String(entry.id).toLowerCase().startsWith(lower))
    if (byPrefix.length === 1) return byPrefix[0]!
    if (byPrefix.length > 1) throw ambiguous(wanted, byPrefix, selfId)
  }
  const ordinary = entries.filter(entry => entry.origin !== 'subagent' && !entry.archived)
  const byTitle = ordinary.filter(entry => entry.title?.trim().toLowerCase() === lower)
  const exactTitles = dropSelf(byTitle, selfId)
  if (exactTitles.length === 1) return exactTitles[0]!
  const byWords = dropSelf(ordinary.filter(entry => matchesQuery(entry, wanted)), selfId)
  if (byWords.length === 1) return byWords[0]!
  if (byWords.length > 1) throw ambiguous(wanted, byWords, selfId)
  throw new ToolArgsError([`no session matches "${wanted}"; session_find lists sessions with their ids`])
}

function dropSelf(entries: readonly Entry[], selfId: SessionId | undefined): Entry[] {
  return entries.length > 1 ? entries.filter(entry => entry.id !== selfId) : [...entries]
}

function ambiguous(reference: string, candidates: readonly Entry[], selfId: SessionId | undefined): ToolArgsError {
  const shown = candidates.slice(0, 8).map(entry => `  ${describeEntry(entry, selfId)}`).join('\n')
  const more = candidates.length > 8 ? `\n  …and ${candidates.length - 8} more` : ''
  return new ToolArgsError([`"${reference}" matches ${candidates.length} sessions; use the full id of one:\n${shown}${more}`])
}
