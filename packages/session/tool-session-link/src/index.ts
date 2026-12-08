/**
 * Model-facing tools for finding other sessions, reading their status, and messaging them so
 * sessions can work with each other.
 * @module @deepseek-ai/dsh-tool-session-link
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { createLogLoader, formatTime, plainText } from '@deepseek-ai/dsh-tool-session-transcript'
import type {} from '@deepseek-ai/dsh-workspace'
import { describeEntry, listEntries, matchesQuery, resolveTarget } from './directory.ts'
import type { Entry } from './directory.ts'

export * from './directory.ts'

/** Cordis plugin identity. */
export const name = 'tool-session-link'
/** Services the link tools use. */
export const inject = [
  'tools',
  'sessions',
  'agents',
  'sessionQuery',
  'sessionController',
  'sessionProjections',
  'workspaceRegistry',
]

/** Configuration for the link tools. */
export interface Config {
  /** Longest message one call may send. Default 8000. */
  maxMessageChars?: number
  /** Messages one session may send to one other session within the window. Default 12. */
  rateLimitCount?: number
  /** Length of that window in seconds. Default 300. */
  rateLimitWindowSeconds?: number
  /** Longest `wait_seconds` a call may ask for. Default 300. */
  maxWaitSeconds?: number
  /** Longest reply text handed back after waiting. Default 4000. */
  maxReplyChars?: number
}

/** Runtime configuration schema. */
export const Config: z<Config> = z.object({
  maxMessageChars: z.number().default(8000),
  rateLimitCount: z.number().default(12),
  rateLimitWindowSeconds: z.number().default(300),
  maxWaitSeconds: z.number().default(300),
  maxReplyChars: z.number().default(4000),
})

/** Resolved settings. */
export interface Settings {
  readonly maxMessageChars: number
  readonly rateLimitCount: number
  readonly rateLimitWindowSeconds: number
  readonly maxWaitSeconds: number
  readonly maxReplyChars: number
}

/**
 * Fill defaults and reject values that cannot work.
 * @param config - raw plugin configuration.
 * @returns settings with every field set.
 * @throws Error when a field is not a positive integer.
 */
export function resolveSettings(config: Config): Settings {
  const settings: Settings = {
    maxMessageChars: config.maxMessageChars ?? 8000,
    rateLimitCount: config.rateLimitCount ?? 12,
    rateLimitWindowSeconds: config.rateLimitWindowSeconds ?? 300,
    maxWaitSeconds: config.maxWaitSeconds ?? 300,
    maxReplyChars: config.maxReplyChars ?? 4000,
  }
  for (const [key, value] of Object.entries(settings)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`tool-session-link: ${key} must be a positive integer`)
  }
  return settings
}

/** Failures a caller can tell apart without parsing the message. */
export type SessionLinkErrorCode =
  | 'SESSION_LINK_SELF'
  | 'SESSION_LINK_ARCHIVED'
  | 'SESSION_LINK_SUBAGENT'
  | 'SESSION_LINK_RATE_LIMIT'

/** A message that was refused before the target accepted it. */
export class SessionLinkError extends HarnessError {
  override readonly code: SessionLinkErrorCode

  /**
   * @param message - actionable description of the refusal.
   * @param code - stable classification.
   * @param options - original cause.
   */
  constructor(message: string, code: SessionLinkErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'SessionLinkError'
    this.code = code
  }
}

/** Sliding-window limit on messages per sender and target pair, so two sessions cannot loop forever. */
export class PairRateLimit {
  private readonly sent = new Map<string, number[]>()

  /**
   * @param count - messages allowed within the window.
   * @param windowMs - window length in milliseconds.
   */
  constructor(private readonly count: number, private readonly windowMs: number) {}

  /**
   * Record a send, or report when the next one is allowed.
   * @param from - sender session id.
   * @param to - target session id.
   * @param now - current time in milliseconds.
   * @returns zero when recorded, else milliseconds until the oldest send leaves the window.
   */
  take(from: string, to: string, now: number): number {
    const key = `${from}>${to}`
    const recent = (this.sent.get(key) ?? []).filter(at => now - at < this.windowMs)
    if (recent.length >= this.count) {
      this.sent.set(key, recent)
      return recent[0]! + this.windowMs - now
    }
    recent.push(now)
    this.sent.set(key, recent)
    return 0
  }
}

/** Collapse whitespace and bound a text to one line. */
function brief(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/** Stop waiting on shared work at cancellation; the work itself keeps its owner. */
async function untilAborted<Value>(operation: Promise<Value>, signal: AbortSignal): Promise<Value> {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([operation, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Resolve after `ms`, or reject when the signal aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return untilAborted(new Promise<void>(resolve => { setTimeout(resolve, ms) }), signal)
}

/**
 * Resolve to `true` when the agent goes idle within `ms`, else `false`.
 * @param agent - the agent to wait on.
 * @param ms - longest wait.
 * @param signal - cancellation.
 */
async function idleWithin(agent: Agent, ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return false
  const timeout = new Promise<boolean>(resolve => { setTimeout(() => { resolve(false) }, ms) })
  return untilAborted(Promise.race([agent.whenIdle().then(() => true), timeout]), signal)
}

/** Position of the user message with `id`, searching from the log's end. */
function findMessage(events: readonly SessionEvent[], id: string): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type === 'user/message' && String(event.data.id) === id) return index
  }
  return -1
}

/** What happened to a delivered message within the wait budget. */
export type Outcome =
  | { readonly phase: 'queued' }
  | {
    readonly phase: 'working' | 'replied'
    readonly reply: string
    readonly toolCalls: number
  }

/**
 * Wait for the target to act on a delivered message and collect what it said.
 * @param agent - the target agent.
 * @param messageId - id of the delivered user message.
 * @param budgetMs - total time to wait.
 * @param signal - cancellation.
 * @returns `queued` when the target had not yet read the message, `working` when its turn is still
 * running, `replied` when it finished; the reply is its latest assistant text since the message.
 */
export async function awaitOutcome(agent: Agent, messageId: string, budgetMs: number, signal: AbortSignal): Promise<Outcome> {
  const deadline = Date.now() + budgetMs
  let events = await agent.session.readEvents()
  let at = findMessage(events, messageId)
  while (at < 0) {
    if (Date.now() >= deadline) return { phase: 'queued' }
    await sleep(150, signal)
    events = await agent.session.readEvents()
    at = findMessage(events, messageId)
  }
  const idle = await idleWithin(agent, deadline - Date.now(), signal)
  events = await agent.session.readEvents()
  at = findMessage(events, messageId)
  let reply = ''
  let toolCalls = 0
  for (const event of events.slice(at + 1)) {
    if (event.type === 'assistant/message') {
      const text = plainText(event.data.message.content)
      if (text.length > 0) reply = text
    } else if (event.type === 'tool/call') toolCalls += 1
  }
  return { phase: idle ? 'replied' : 'working', reply, toolCalls }
}

/**
 * Compose the text a target reads.
 * @param sender - the sending session's entry, when known.
 * @param senderId - the sending session's id.
 * @param text - the message the sender wrote.
 * @returns the message with sender attribution and reply guidance.
 */
export function composeMessage(sender: Entry | undefined, senderId: SessionId, text: string): string {
  const title = sender?.title === undefined ? '' : ` ("${brief(sender.title, 80)}")`
  const where = sender?.cwd === undefined ? '' : `, working in ${sender.cwd}`
  return [
    `Message from session ${senderId}${title}${where}. It is from another agent session, not from the user:`,
    '',
    text,
    '',
    `[Delivered by session_message. If this needs an answer, reply with session_message to="${senderId}" and leave wait_seconds out. Do not send thanks or acknowledgements, so the two sessions cannot loop.]`,
  ].join('\n')
}

/** Text for `session_message`'s result. */
function renderDelivery(target: Entry, messageId: string, before: string, outcome: Outcome | undefined, waited: number, maxReply: number): string {
  const label = `session ${target.id}${target.title === undefined ? '' : ` "${brief(target.title, 60)}"`}`
  const woke = before === 'dormant' ? ' (it was stored on disk and has been woken)' : before === 'running' ? ' (it was mid-turn and reads this at its next step)' : ''
  const lines = [`Delivered to ${label}${woke}. message_id: ${messageId}`]
  if (outcome === undefined) {
    lines.push('It is working on it asynchronously; its reply, if any, arrives here as a new message. Use session_status or transcript_read session_id=<id> tail=true to look.')
  } else if (outcome.phase === 'queued') {
    lines.push(`It had not read the message within ${waited}s (it is busy). The message stays queued; check later with session_status.`)
  } else {
    const reply = outcome.reply.length > maxReply ? `${outcome.reply.slice(0, maxReply)}\n… [reply cut at ${maxReply} characters; transcript_read session_id=${target.id} tail=true has the rest]` : outcome.reply
    const tools = outcome.toolCalls > 0 ? `, ${outcome.toolCalls} tool calls` : ''
    if (outcome.phase === 'working') lines.push(`Still working after ${waited}s${tools}.${reply.length > 0 ? ` Its latest text so far:\n${reply}` : ''}`)
    else lines.push(`It finished its turn${tools}.${reply.length > 0 ? ` Its reply:\n${reply}` : ' It produced no text reply.'}`)
  }
  return lines.join('\n')
}

/**
 * Register the link tools.
 * @param ctx - context providing the tool registry and session services.
 * @param config - plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const settings = resolveSettings(config)
  const limiter = new PairRateLimit(settings.rateLimitCount, settings.rateLimitWindowSeconds * 1000)
  const loader = createLogLoader(ctx, { cacheSeconds: 20 })
  const text = (_args: unknown, value: string) => [{ type: 'text' as const, text: value }]
  const caller = (agent: Agent | undefined): Agent => {
    if (agent === undefined) throw new ToolContextUnavailableError('this tool requires a calling session')
    return agent
  }

  ctx.tools.register(defineTool({
    name: 'session_find',
    environment: 'independent',
    description: [
      'Find other sessions you can talk to: ordinary conversations, newest activity first, with id, title, state and working directory.',
      'State is running (mid-turn), idle (loaded, waiting), or dormant (stored on disk; messaging it wakes it).',
      'query keeps sessions whose title, id or directory contain every word. Archived sessions are hidden unless asked for.',
      'The user can also tag a session with @ in the composer; the tag gives you its id, which you can pass to session_message, session_status and the transcript tools.',
    ].join(' '),
    parameters: {
      query: { type: 'string', description: 'Words to look for in the title, id or directory.' },
      state: { type: 'string', enum: ['running', 'idle', 'dormant'], description: 'Only sessions in this state.' },
      include_archived: { type: 'boolean', description: 'Include archived sessions. Default false.' },
      limit: { type: 'integer', description: 'Sessions to list (default 15, at most 50).' },
    },
    output: { schema: { type: 'string' }, render: text },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'read', title: args.query === undefined ? 'Find sessions' : `Find sessions: ${brief(args.query, 60)}`, rawInput: args.query }),
    async execute(args, exec) {
      const selfId = exec.agent?.id
      const limit = Math.min(Math.max(args.limit ?? 15, 1), 50)
      const entries = (await listEntries(ctx, exec.signal))
        .filter(entry => entry.origin !== 'subagent')
        .filter(entry => args.include_archived === true || !entry.archived)
        .filter(entry => args.state === undefined || entry.state === args.state)
        .filter(entry => matchesQuery(entry, args.query ?? ''))
      if (entries.length === 0) return 'No sessions match.'
      const shown = entries.slice(0, limit)
      const lines = [`${entries.length} session${entries.length === 1 ? '' : 's'}${entries.length > shown.length ? `, showing ${shown.length}` : ''}:`]
      for (const entry of shown) lines.push(`${describeEntry(entry, selfId)}  active ${formatTime(entry.lastActiveAt)}`)
      return lines.join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'session_status',
    environment: 'independent',
    description: [
      'Show where another session stands: its state, turn count, last request it received and the tail of its last reply.',
      'Cheap way to check whether a session you messaged has finished. For the full conversation use transcript_outline or transcript_read with its session_id.',
      'session accepts a session id, an id prefix, or a title fragment.',
    ].join(' '),
    parameters: {
      session: { type: 'string', required: true, description: 'Session id, id prefix, or title fragment.' },
    },
    output: { schema: { type: 'string' }, render: text },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'read', title: 'Session status', rawInput: args.session }),
    async execute(args, exec) {
      const selfId = exec.agent?.id
      const target = resolveTarget(await listEntries(ctx, exec.signal), args.session, selfId)
      const log = await loader.load(target.id, exec.signal)
      const last = log.turns[log.turns.length - 1]
      const prompt = last?.prompts[last.prompts.length - 1]
      const lines = [
        `Session ${target.id}${target.title === undefined ? '' : ` "${brief(target.title, 80)}"`}${target.id === selfId ? ' (this is you)' : ''} — ${target.state}${target.archived ? ', archived' : ''}`,
        `cwd: ${target.cwd ?? '(none)'}; created ${formatTime(target.createdAt)}; last prompt ${formatTime(target.lastActiveAt)}`,
        `Turns: ${log.turns.length}${last === undefined ? '' : `; latest T${last.turn} #${last.firstSeq}–#${last.endSeq} [${last.ended ?? 'open'}]`}`,
      ]
      if (prompt !== undefined) lines.push(`Last message it received (from ${prompt.from}): "${brief(prompt.text, 400)}"`)
      if (last !== undefined && last.assistantTail.length > 0) lines.push(`Its last reply: "${brief(last.assistantTail, 600)}"`)
      lines.push(`Read more: transcript_outline session_id=${target.id}, or transcript_read session_id=${target.id} tail=true.`)
      return lines.join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'session_message',
    environment: 'independent',
    description: [
      'Send a message to another session, which reads it as a new request from you and acts on it. Use it to hand work to a session, ask it something, or answer a message it sent you.',
      'to accepts a session id, an id prefix, or a title fragment (see session_find). Messages are not private from the user: they appear in the target session.',
      'Delivery is immediate: an idle or stored session starts working at once, a running one reads it at its next step.',
      'By default the call returns once delivered and the target\'s reply, if any, arrives later as a message to you. Set wait_seconds to block until the target finishes its turn and get its reply text back; do not wait when you are answering a message, and do not send acknowledgements.',
      'Only message sessions when the user asked you to, or when you are working on a task with a session the user connected you to.',
    ].join(' '),
    parameters: {
      to: { type: 'string', required: true, description: 'Target session id, id prefix, or title fragment.' },
      message: { type: 'string', required: true, description: 'What to tell the session. Say what you need and what done looks like; it cannot see your conversation.' },
      wait_seconds: { type: 'integer', description: 'Wait up to this many seconds for the target to finish its turn and return its reply. Default 0: do not wait.' },
    },
    output: { schema: { type: 'string' }, render: text },
    timeoutMs: (settings.maxWaitSeconds + 60) * 1000,
    presentCall: args => ({
      card: 'generic',
      kind: 'other',
      title: `Message session ${brief(args.to, 40)}`,
      rawInput: args.to,
      content: [{ type: 'text', text: args.message }],
    }),
    async execute(args, exec) {
      const sender = caller(exec.agent)
      const body = args.message.trim()
      if (body.length === 0) throw new ToolArgsError(['message must contain non-whitespace text'])
      if (args.message.length > settings.maxMessageChars) {
        throw new ToolArgsError([`message is ${args.message.length} characters; the limit is ${settings.maxMessageChars}. Put long material in a file and send its path.`])
      }
      const wait = Math.min(Math.max(args.wait_seconds ?? 0, 0), settings.maxWaitSeconds)
      const entries = await listEntries(ctx, exec.signal)
      const target = resolveTarget(entries, args.to, sender.id)
      if (target.id === sender.id) throw new SessionLinkError('session_message needs another session; this is yours', 'SESSION_LINK_SELF')
      if (target.origin === 'subagent') {
        throw new SessionLinkError(`session ${target.id} belongs to a subagent; use send_message for subagents`, 'SESSION_LINK_SUBAGENT')
      }
      const archivedMessage = `session ${target.id} is archived; unarchive it before sending a message`
      if (target.archived) throw new SessionLinkError(archivedMessage, 'SESSION_LINK_ARCHIVED')
      const found = await untilAborted(ctx.sessionController.resolveAgent(target.id), exec.signal)
      if ('error' in found) {
        if (found.error.code !== 'session/agent-busy') throw found.error
        throw new SessionLinkError(`session ${target.id} is owned by a subagent and cannot be messaged`, 'SESSION_LINK_SUBAGENT', { cause: found.error })
      }
      exec.signal.throwIfAborted()
      if (ctx.workspaceRegistry.archivedSessionIds.includes(target.id)) throw new SessionLinkError(archivedMessage, 'SESSION_LINK_ARCHIVED')
      const retryIn = limiter.take(sender.id, target.id, Date.now())
      if (retryIn > 0) {
        throw new SessionLinkError(
          `${settings.rateLimitCount} messages to session ${target.id} within ${settings.rateLimitWindowSeconds}s is the limit, which stops two sessions looping; try again in ${Math.ceil(retryIn / 1000)}s`,
          'SESSION_LINK_RATE_LIMIT',
        )
      }
      const self = entries.find(entry => entry.id === sender.id)
      const message = createUserMessage({
        content: [{ type: 'text', text: composeMessage(self, sender.id, body) }],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: sender.id },
      })
      found.agent.steer(message)
      const outcome = wait === 0 ? undefined : await awaitOutcome(found.agent, String(message.id), wait * 1000, exec.signal)
      return renderDelivery(target, String(message.id), target.state, outcome, wait, settings.maxReplyChars)
    },
  }))
}
