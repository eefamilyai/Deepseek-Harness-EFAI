/**
 * Model-facing tools that outline, read and search a session's complete transcript — the full
 * event log, including what compaction has since removed from the model's context.
 * @module @deepseek-ai/dsh-tool-session-transcript
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createLogLoader } from './load.ts'
import type { LogLoader, SessionLog } from './load.ts'
import { lowerBound } from './model.ts'
import type { TurnSummary } from './model.ts'
import {
  describeEvent,
  eventHeader,
  formatEvent,
  formatTime,
  isDefaultVisible,
  matchesTypes,
  truncateMiddle,
} from './render.ts'

export * from './load.ts'
export * from './model.ts'
export * from './render.ts'

/** Cordis plugin identity. */
export const name = 'tool-session-transcript'
/** Services the transcript tools read. */
export const inject = ['tools', 'sessions', 'sessionQuery']

/** Configuration for the transcript tools. */
export interface Config {
  /** Let the tools read sessions other than the caller's own. Default true. */
  crossSession?: boolean
  /** Characters kept of one event body unless the call raises it. Default 2000. */
  eventChars?: number
  /** Largest `max_chars` a call may ask for. Default 100000. */
  maxEventChars?: number
  /** Characters of one response before it stops and offers a continuation. Default 60000. */
  responseChars?: number
  /** Events returned when `limit` is omitted. Default 40. */
  defaultLimit?: number
  /** Largest accepted `limit`. Default 200. */
  maxLimit?: number
  /** Seconds a stored session's decoded log is reused between calls. Default 20. */
  cacheSeconds?: number
}

/** Runtime configuration schema. */
export const Config: z<Config> = z.object({
  crossSession: z.boolean().default(true),
  eventChars: z.number().default(2000),
  maxEventChars: z.number().default(100_000),
  responseChars: z.number().default(60_000),
  defaultLimit: z.number().default(40),
  maxLimit: z.number().default(200),
  cacheSeconds: z.number().default(20),
})

/** Resolved settings every tool shares. */
export interface Settings {
  readonly crossSession: boolean
  readonly eventChars: number
  readonly maxEventChars: number
  readonly responseChars: number
  readonly defaultLimit: number
  readonly maxLimit: number
  readonly cacheSeconds: number
}

/**
 * Fill defaults and reject values that cannot work.
 * @param config - raw plugin configuration.
 * @returns settings with every field set.
 * @throws Error when a numeric field is not a positive integer.
 */
export function resolveSettings(config: Config): Settings {
  const settings: Settings = {
    crossSession: config.crossSession ?? true,
    eventChars: config.eventChars ?? 2000,
    maxEventChars: config.maxEventChars ?? 100_000,
    responseChars: config.responseChars ?? 60_000,
    defaultLimit: config.defaultLimit ?? 40,
    maxLimit: config.maxLimit ?? 200,
    cacheSeconds: config.cacheSeconds ?? 20,
  }
  for (const key of ['eventChars', 'maxEventChars', 'responseChars', 'defaultLimit', 'maxLimit'] as const) {
    if (!Number.isSafeInteger(settings[key]) || settings[key] <= 0) {
      throw new Error(`tool-session-transcript: ${key} must be a positive integer`)
    }
  }
  if (!Number.isFinite(settings.cacheSeconds) || settings.cacheSeconds < 0) {
    throw new Error('tool-session-transcript: cacheSeconds must be zero or positive')
  }
  if (settings.defaultLimit > settings.maxLimit) throw new Error('tool-session-transcript: defaultLimit exceeds maxLimit')
  if (settings.eventChars > settings.maxEventChars) throw new Error('tool-session-transcript: eventChars exceeds maxEventChars')
  return settings
}

/** Collapse whitespace so a prompt or answer fits one outline line. */
function brief(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * Pick the session a call addresses.
 * @param loader - log loader, used to resolve an explicit reference.
 * @param settings - resolved settings.
 * @param reference - the call's `session_id`, when given.
 * @param exec - tool run context carrying the calling agent.
 * @returns the target session id.
 * @throws ToolArgsError when the reference is unknown or cross-session reading is off.
 */
export async function targetSession(
  loader: LogLoader,
  settings: Settings,
  reference: string | undefined,
  exec: ToolRunContext,
): Promise<SessionId> {
  const self = exec.agent?.id
  if (reference === undefined || reference.trim().length === 0) {
    if (self === undefined) throw new ToolContextUnavailableError('this tool needs a calling session; pass session_id')
    return self
  }
  const id = await loader.resolve(reference, exec.signal)
  if (!settings.crossSession && id !== self) {
    throw new ToolArgsError(['reading other sessions is switched off (tool-session-transcript crossSession=false)'])
  }
  return id
}

/** First line of every response: which session, how big, whether it is the caller's own. */
function banner(log: SessionLog, self: SessionId | undefined): string {
  const first = log.events.length === 0 ? 0 : Number(log.events[0]!.seq)
  const last = log.events.length === 0 ? 0 : Number(log.events[log.events.length - 1]!.seq)
  const mine = self !== undefined && log.header.id === self ? ' (this session)' : ''
  const title = log.title === undefined ? '' : ` "${brief(log.title, 80)}"`
  return `Session ${log.header.id}${title}${mine} — ${log.live ? 'live' : 'stored'}, ${log.events.length} events #${first}–#${last}, ${log.turns.length} turns`
}

/** Clamp a model-supplied count into `1..max`, falling back to a default. */
function clampCount(value: number | undefined, fallback: number, max: number, label: string): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) throw new ToolArgsError([`${label} must be a positive integer`])
  return Math.min(value, max)
}

/** Reject a non-integer or negative seq. */
function seqArg(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < 0) throw new ToolArgsError([`${label} must be a non-negative integer`])
  return value
}

/**
 * Render the outline of a session.
 * @param log - session log.
 * @param self - id of the calling session.
 * @param args - `from_turn` and `limit`.
 * @returns the outline text.
 */
export function renderOutline(
  log: SessionLog,
  self: SessionId | undefined,
  args: { from_turn?: number; limit?: number },
  limit: number,
): string {
  const lines = [banner(log, self)]
  const header = log.header
  lines.push(`cwd: ${header.cwd ?? '(none)'}; created ${formatTime(header.createdAt)}${header.origin === undefined ? '' : `; origin ${header.origin}`}${log.inheritedEventCount > 0 ? `; forked, first ${log.inheritedEventCount} events inherited` : ''}`)
  let current = 0
  let compacted = 0
  for (const state of log.surface.state.values()) {
    if (state === 'current') current += 1
    else compacted += 1
  }
  lines.push(`Model context holds ${current} message events; ${compacted} more were compacted away (they stay readable here, marked [compacted]).`)
  if (log.surface.replaced.size > 0) {
    lines.push('Compactions:')
    for (const [seq, removed] of log.surface.replaced) {
      const event = log.events[lowerBound(log.events, seq)]!
      lines.push(`  #${seq} ${formatTime(event.time)} replaced ${removed.length} events (#${Math.min(...removed)}–#${Math.max(...removed)})`)
    }
  }
  const all = log.turns
  const from = args.from_turn
  let shown: readonly TurnSummary[]
  if (from === undefined) shown = all.slice(-limit)
  else shown = all.filter(turn => turn.turn >= from).slice(0, limit)
  if (shown.length === 0) {
    lines.push(all.length === 0 ? 'No turns yet.' : `No turns at or after ${from}; turns run ${all[0]!.turn}–${all[all.length - 1]!.turn}.`)
    return lines.join('\n')
  }
  const firstShown = shown[0]!.turn
  const lastShown = shown[shown.length - 1]!.turn
  const more = [
    firstShown > all[0]!.turn ? `earlier: from_turn=${Math.max(0, firstShown - limit)}` : undefined,
    lastShown < all[all.length - 1]!.turn ? `later: from_turn=${lastShown + 1}` : undefined,
  ].filter(Boolean).join('; ')
  lines.push(`Turns ${firstShown}–${lastShown} of ${all.length}${more.length > 0 ? ` (${more})` : ''}:`)
  for (const turn of shown) {
    const prompt = turn.prompts[0]
    const asks = prompt === undefined ? 'no prompt' : `${prompt.from}: "${brief(prompt.text, 160)}"`
    const steered = turn.prompts.length > 1 ? ` (+${turn.prompts.length - 1} more messages)` : ''
    const tools = [...turn.tools].map(([tool, count]) => `${tool}×${count}`).join(' ')
    const status = turn.ended ?? 'open'
    lines.push(
      `T${turn.turn} #${turn.firstSeq}–#${turn.endSeq} ${formatTime(turn.startTime)} [${status}] ${asks}${steered}`
      + `${tools.length > 0 ? ` | tools ${tools}${turn.toolErrors > 0 ? ` (${turn.toolErrors} failed)` : ''}` : ''}`
      + `${turn.assistantTail.length > 0 ? ` | reply: "${brief(turn.assistantTail, 160)}"` : ''}`,
    )
  }
  lines.push('Read a turn with transcript_read turn=<n>; find text with transcript_search.')
  return lines.join('\n')
}

/** Arguments of `transcript_read`. */
export interface ReadArgs {
  from_seq?: number
  to_seq?: number
  turn?: number
  limit?: number
  tail?: boolean
  types?: string[]
  include_reasoning?: boolean
  max_chars?: number
}

/**
 * Render a window of events.
 * @param log - session log.
 * @param self - id of the calling session.
 * @param args - window, filter and truncation arguments.
 * @param settings - resolved settings.
 * @returns the transcript text with a continuation hint when the window was cut short.
 */
export function renderRead(log: SessionLog, self: SessionId | undefined, args: ReadArgs, settings: Settings): string {
  const limit = clampCount(args.limit, settings.defaultLimit, settings.maxLimit, 'limit')
  const bodyChars = clampCount(args.max_chars, settings.eventChars, settings.maxEventChars, 'max_chars')
  let low = seqArg(args.from_seq, 'from_seq') ?? 0
  let high = seqArg(args.to_seq, 'to_seq') ?? Number.POSITIVE_INFINITY
  if (args.turn !== undefined) {
    const turn = log.turns.find(candidate => candidate.turn === args.turn)
    if (turn === undefined) {
      const known = log.turns.length === 0 ? 'the log has no turns' : `turns run ${log.turns[0]!.turn}–${log.turns[log.turns.length - 1]!.turn}`
      throw new ToolArgsError([`no turn ${args.turn}; ${known}`])
    }
    low = Math.max(low, turn.firstSeq)
    high = Math.min(high, turn.endSeq)
  }
  const filters = args.types?.map(type => type.trim()).filter(type => type.length > 0)
  const wanted = (type: string): boolean => filters !== undefined && filters.length > 0
    ? matchesTypes(type, filters)
    : isDefaultVisible(type)
  const start = lowerBound(log.events, low)
  const end = Number.isFinite(high) ? lowerBound(log.events, high + 1) : log.events.length
  const candidates = log.events.slice(start, end).filter(event => wanted(event.type))
  const lines = [banner(log, self)]
  if (candidates.length === 0) {
    lines.push('No matching events in that range. Pass types=[...] to include more event kinds (step, tool, system, request, developer).')
    return lines.join('\n')
  }
  const picked = args.tail === true ? candidates.slice(-limit) : candidates.slice(0, limit)
  const options = { reasoning: args.include_reasoning === true, argumentChars: Math.min(bodyChars, 600) }
  // A tail read fills its budget from the newest event backwards.
  const ordered = args.tail === true ? [...picked].reverse() : picked
  const blocks: string[] = []
  let used = 0
  let shortened = 0
  for (const event of ordered) {
    const described = describeEvent(event, log.toolNames, options)
    const rendered = formatEvent(event, described, log.surface.state.get(Number(event.seq)), bodyChars)
    if (blocks.length > 0 && used + rendered.text.length > settings.responseChars) break
    blocks.push(rendered.text)
    used += rendered.text.length + 1
    if (rendered.omitted > 0) shortened += 1
  }
  const shown = blocks.length
  if (args.tail === true) blocks.reverse()
  lines.push(`Showing ${shown} of ${candidates.length} matching events${args.turn === undefined ? '' : ` in turn ${args.turn}`}:`, '', ...blocks)
  if (args.tail === true) {
    const firstShown = ordered[shown - 1]!
    if (candidates[0] !== firstShown) lines.push('', `Earlier events: call transcript_read with tail=true and to_seq=${Number(firstShown.seq) - 1}.`)
  } else if (shown < candidates.length) {
    lines.push('', `More events: call transcript_read with from_seq=${Number(candidates[shown]!.seq)}.`)
  }
  if (shortened > 0) {
    lines.push(`${shortened} event bodies were shortened to ${bodyChars} characters; read one in full with from_seq=<seq> limit=1 max_chars=<up to ${settings.maxEventChars}>.`)
  }
  return lines.join('\n')
}

/** Arguments of `transcript_search`. */
export interface SearchArgs {
  query: string
  regex?: boolean
  case_sensitive?: boolean
  types?: string[]
  from_seq?: number
  to_seq?: number
  limit?: number
  context_chars?: number
  include_reasoning?: boolean
}

/** Longest event text a regular expression is run against. */
const SEARCH_TEXT_CAP = 400_000

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Search the whole log, compacted events included.
 * @param log - session log.
 * @param self - id of the calling session.
 * @param args - query and window arguments.
 * @param settings - resolved settings.
 * @returns one snippet per matching event with a continuation hint.
 */
export function renderSearch(log: SessionLog, self: SessionId | undefined, args: SearchArgs, settings: Settings): string {
  if (args.query.length === 0) throw new ToolArgsError(['query must not be empty'])
  const limit = clampCount(args.limit, 20, 100, 'limit')
  const context = clampCount(args.context_chars, 120, 1000, 'context_chars')
  let pattern: RegExp
  try {
    pattern = new RegExp(args.regex === true ? args.query : escapeRegex(args.query), args.case_sensitive === true ? 'u' : 'iu')
  } catch (error) {
    throw new ToolArgsError([`query is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`])
  }
  const filters = args.types?.map(type => type.trim()).filter(type => type.length > 0)
  const wanted = (type: string): boolean => filters !== undefined && filters.length > 0
    ? matchesTypes(type, filters)
    : isDefaultVisible(type) && !type.startsWith('turn/')
  const low = seqArg(args.from_seq, 'from_seq') ?? 0
  const high = seqArg(args.to_seq, 'to_seq')
  const start = lowerBound(log.events, low)
  const end = high === undefined ? log.events.length : lowerBound(log.events, high + 1)
  const options = { reasoning: args.include_reasoning === true, argumentChars: 4000 }
  const hits: string[] = []
  let total = 0
  let nextSeq: number | undefined
  for (let index = start; index < end; index += 1) {
    const event = log.events[index]!
    if (!wanted(event.type)) continue
    const described = describeEvent(event, log.toolNames, options)
    const text = `${described.label}\n${described.body}`.slice(0, SEARCH_TEXT_CAP)
    const match = pattern.exec(text)
    if (match === null) continue
    total += 1
    if (hits.length >= limit) {
      nextSeq ??= Number(event.seq)
      continue
    }
    const at = match.index
    const before = text.slice(Math.max(0, at - context), at)
    const after = text.slice(at + match[0].length, at + match[0].length + context)
    const snippet = brief(`${at > context ? '…' : ''}${before}«${match[0]}»${after}`, context * 2 + match[0].length + 8)
    hits.push(`${eventHeader(event, described.label, log.surface.state.get(Number(event.seq)))}\n  ${snippet}`)
  }
  const lines = [banner(log, self)]
  if (total === 0) {
    lines.push(`No event matches ${args.regex === true ? 'the pattern' : 'the text'} ${JSON.stringify(args.query)} in #${low}–${high === undefined ? 'end' : `#${high}`}.`)
    return lines.join('\n')
  }
  lines.push(`${total} matching event${total === 1 ? '' : 's'}${total > hits.length ? `, showing the first ${hits.length}` : ''}:`, '', ...hits)
  if (nextSeq !== undefined) lines.push('', `More matches: call transcript_search again with from_seq=${nextSeq}.`)
  lines.push('', 'Open one with transcript_read from_seq=<seq> limit=1 (add max_chars for the whole body).')
  const result = lines.join('\n')
  return truncateMiddle(result, settings.responseChars).text
}

const sessionParameter = {
  type: 'string',
  description: 'Session id, or a unique prefix of one. Omit for your own session, which includes everything compaction has since removed from your context.',
} as const

/**
 * Register the transcript tools.
 * @param ctx - context providing the tool registry and session services.
 * @param config - plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const settings = resolveSettings(config)
  const loader = createLogLoader(ctx, { cacheSeconds: settings.cacheSeconds })
  const text = (_args: unknown, value: string) => [{ type: 'text' as const, text: value }]

  ctx.tools.register(defineTool({
    name: 'transcript_outline',
    environment: 'independent',
    description: [
      'Outline the full transcript of a session: size, compactions, and one line per turn (prompt, tools used, how it ended, final reply).',
      'The transcript is the session\'s complete event log, kept on disk even after context compaction removed the early part from what you can see.',
      'Start here to orient yourself in a long conversation, then use transcript_read for detail and transcript_search to find something.',
      `Shows the latest turns by default; use from_turn to page. Works on other sessions by id.`,
    ].join(' '),
    parameters: {
      session_id: sessionParameter,
      from_turn: { type: 'integer', description: 'First turn number to list. Omit to list the latest turns.' },
      limit: { type: 'integer', description: 'Turns to list (default 30, at most 200).' },
    },
    output: { schema: { type: 'string' }, render: text },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'read', title: 'Outline transcript', rawInput: args.session_id ?? 'this session' }),
    async execute(args, exec) {
      const id = await targetSession(loader, settings, args.session_id, exec)
      const log = await loader.load(id, exec.signal)
      return renderOutline(log, exec.agent?.id, args, clampCount(args.limit, 30, 200, 'limit'))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'transcript_read',
    environment: 'independent',
    description: [
      'Read events from the full transcript of a session, in order, with seq numbers (#seq).',
      'Select a window with from_seq/to_seq or a whole turn with turn=<n>, or take the end of the log with tail=true.',
      'By default shows user messages, assistant messages (with their tool calls), tool results and turn boundaries; types=[...] picks other kinds (step, tool, system, developer, request, compaction, or exact names like tool/call).',
      'Events compaction has removed from model context are marked [compacted]; they are still here. Long bodies are cut in the middle; raise max_chars to read one whole.',
      'A response ends with the exact call that continues it.',
    ].join(' '),
    parameters: {
      session_id: sessionParameter,
      from_seq: { type: 'integer', description: 'First event seq to include.' },
      to_seq: { type: 'integer', description: 'Last event seq to include.' },
      turn: { type: 'integer', description: 'Read one whole turn by number (see transcript_outline).' },
      limit: { type: 'integer', description: 'Events to return (default 40, at most 200).' },
      tail: { type: 'boolean', description: 'Return the last `limit` events of the range instead of the first.' },
      types: { type: 'array', items: { type: 'string' }, description: 'Event kinds to include, replacing the default set. A name matches its sub-kinds: "tool" selects tool/call and tool/result.' },
      include_reasoning: { type: 'boolean', description: 'Include assistant reasoning text. Default false.' },
      max_chars: { type: 'integer', description: 'Characters kept of each event body (default 2000, at most 100000).' },
    },
    output: { schema: { type: 'string' }, render: text },
    isConcurrencySafe: () => true,
    presentCall: args => ({
      card: 'generic',
      kind: 'read',
      title: args.turn !== undefined ? `Read transcript turn ${args.turn}` : args.tail === true ? 'Read transcript tail' : `Read transcript from #${args.from_seq ?? 0}`,
      rawInput: args.session_id ?? 'this session',
    }),
    async execute(args, exec) {
      const id = await targetSession(loader, settings, args.session_id, exec)
      const log = await loader.load(id, exec.signal)
      return renderRead(log, exec.agent?.id, args, settings)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'transcript_search',
    environment: 'independent',
    description: [
      'Search the full transcript of a session for text, including events compaction removed from your context.',
      'Literal and case-insensitive by default; regex=true takes a JavaScript regular expression.',
      'Searches user messages, assistant messages, tool names and tool results by default; types=[...] changes that.',
      'Returns one snippet per matching event with its #seq; open it with transcript_read from_seq=<seq> limit=1.',
    ].join(' '),
    parameters: {
      query: { type: 'string', required: true, description: 'Text or pattern to find.' },
      session_id: sessionParameter,
      regex: { type: 'boolean', description: 'Treat query as a regular expression.' },
      case_sensitive: { type: 'boolean', description: 'Match case exactly.' },
      types: { type: 'array', items: { type: 'string' }, description: 'Event kinds to search, replacing the default set.' },
      from_seq: { type: 'integer', description: 'First event seq to search.' },
      to_seq: { type: 'integer', description: 'Last event seq to search.' },
      limit: { type: 'integer', description: 'Matches to show (default 20, at most 100).' },
      context_chars: { type: 'integer', description: 'Characters of context on each side of a match (default 120).' },
      include_reasoning: { type: 'boolean', description: 'Also search assistant reasoning text.' },
    },
    output: { schema: { type: 'string' }, render: text },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'read', title: `Search transcript: ${brief(args.query, 60)}`, rawInput: args.session_id ?? 'this session' }),
    async execute(args, exec) {
      const id = await targetSession(loader, settings, args.session_id, exec)
      const log = await loader.load(id, exec.signal)
      return renderSearch(log, exec.agent?.id, args, settings)
    },
  }))
}
