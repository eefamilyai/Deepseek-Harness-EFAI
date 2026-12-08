/**
 * Pure folds over a session's raw event log: which events are still in model context, how the log
 * divides into turns, and the plain text of message content.
 * @module @deepseek-ai/dsh-tool-session-transcript/model
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Whether a surface event is still part of what the model reads, or was replaced by a compaction. */
export type SurfaceState = 'current' | 'compacted'

/** Result of {@link foldSurface}. */
export interface SurfaceFold {
  /** State of every surface-bearing event, keyed by seq. Log-only events are absent. */
  readonly state: ReadonlyMap<number, SurfaceState>
  /** For each replacing event, the seqs it shadowed, in surface order. */
  readonly replaced: ReadonlyMap<number, readonly number[]>
}

/**
 * Replay the surface operations of a log.
 *
 * `append` adds a node to the tail. `replace` swaps the surface nodes between `startSeq` and
 * `endSeq` (either order) for the replacing event; a range whose ends are not on the surface is
 * treated as an append so a damaged log still folds.
 * @param events - raw events in ascending seq order.
 * @returns the surface state of each surface-bearing event.
 */
export function foldSurface(events: readonly SessionEvent[]): SurfaceFold {
  const order: number[] = []
  const state = new Map<number, SurfaceState>()
  const replaced = new Map<number, number[]>()
  for (const event of events) {
    const op = event.surfaceOp
    if (op === undefined) continue
    const seq = Number(event.seq)
    state.set(seq, 'current')
    if (op === 'append') {
      order.push(seq)
      continue
    }
    const start = order.indexOf(Number(op.startSeq))
    const end = order.indexOf(Number(op.endSeq))
    if (start < 0 || end < 0) {
      order.push(seq)
      continue
    }
    const low = Math.min(start, end)
    const removed = order.splice(low, Math.max(start, end) - low + 1, seq)
    for (const gone of removed) state.set(gone, 'compacted')
    replaced.set(seq, removed)
  }
  return { state, replaced }
}

/** One human or relayed message that opened or steered a turn. */
export interface PromptRef {
  readonly seq: number
  readonly time: number
  /** `user`, `session <id>` for a message relayed by another session, or the producer's source kind. */
  readonly from: string
  readonly text: string
}

/** Digest of one turn. */
export interface TurnSummary {
  readonly turn: number
  /** First seq that belongs to the turn, including a prompt logged just before `turn/start`. */
  firstSeq: number
  /** Seq of `turn/start`. */
  startSeq: number
  /** Seq of the last event seen inside the turn. */
  endSeq: number
  startTime: number
  endTime: number | undefined
  /** `turn/end` reason kind, or `undefined` while the turn is open or was cut off by the log end. */
  ended: string | undefined
  readonly prompts: PromptRef[]
  /** Text of the latest assistant message of the turn. */
  assistantTail: string
  toolCalls: number
  toolErrors: number
  readonly tools: Map<string, number>
}

/**
 * Describe where a message came from.
 * @param source - the message's source record.
 * @returns a short label such as `user` or `session session-ab12`.
 */
export function sourceLabel(source: { readonly kind: string }): string {
  if (source.kind === 'user') return 'user'
  if (source.kind === 'agent-message') {
    const sender = (source as { senderSessionId?: unknown }).senderSessionId
    return typeof sender === 'string' ? `session ${sender}` : 'another session'
  }
  return source.kind
}

/** Options for {@link blocksText}. */
export interface BlocksTextOptions {
  /** Include reasoning blocks, prefixed `[reasoning]`. Default false. */
  readonly reasoning?: boolean
  /** Include tool-call blocks as `→ name(arguments)`. Default true. */
  readonly toolCalls?: boolean
  /** Longest tool-call argument text. Default 400. */
  readonly argumentChars?: number
}

/** Collapse whitespace runs so an argument string sits on one line. */
function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * Flatten message content to readable text.
 * @param content - content blocks of one message.
 * @param options - which non-text blocks to include.
 * @returns the text, with attachments and tool calls rendered as bracketed markers.
 */
export function blocksText(content: readonly ContentBlock[], options: BlocksTextOptions = {}): string {
  const parts: string[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'reasoning':
        if (options.reasoning === true) parts.push(`[reasoning] ${block.text}`)
        break
      case 'image':
        parts.push(`[image ${[block.attachment.name, block.attachment.mediaType].filter(Boolean).join(' ')}]`)
        break
      case 'file':
        parts.push(`[file ${block.attachment.name}]`)
        break
      case 'tool-call':
        if (options.toolCalls !== false) {
          parts.push(`→ ${block.name}(${oneLine(block.arguments, options.argumentChars ?? 400)})`)
        }
        break
      case 'tool-addition':
        parts.push(`[tool added: ${block.toolName}]`)
        break
      case 'tool-removal':
        parts.push(`[tool removed: ${block.toolName}]`)
        break
      default:
        parts.push(`[${(block as { type: string }).type} block]`)
    }
  }
  return parts.join('\n')
}

/** Text blocks only, joined; what a reader would call the message itself. */
export function plainText(content: readonly ContentBlock[]): string {
  return blocksText(content, { toolCalls: false }).trim()
}

/**
 * Map every tool call id in a log to its tool name, from `tool/call` events and from the
 * tool-call blocks of assistant messages.
 * @param events - raw events.
 * @returns the lookup used to label tool results.
 */
export function toolNameIndex(events: readonly SessionEvent[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const event of events) {
    if (event.type === 'tool/call') names.set(String(event.data.callId), event.data.name)
    else if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') names.set(String(block.id), block.name)
      }
    }
  }
  return names
}

/**
 * Divide a log into turns.
 *
 * A user message logged before its `turn/start` is attached to the turn that starts next; one
 * logged inside an open turn (steering) belongs to that turn.
 * @param events - raw events in ascending seq order.
 * @returns one summary per `turn/start`, in log order.
 */
export function buildTurns(events: readonly SessionEvent[]): TurnSummary[] {
  const turns: TurnSummary[] = []
  const byNumber = new Map<number, TurnSummary>()
  let open: TurnSummary | undefined
  let pending: PromptRef[] = []
  for (const event of events) {
    const seq = Number(event.seq)
    if (event.type === 'user/message') {
      const prompt: PromptRef = {
        seq,
        time: event.time,
        from: sourceLabel(event.data.source),
        text: plainText(event.data.content),
      }
      if (open === undefined) pending.push(prompt)
      else open.prompts.push(prompt)
    } else if (event.type === 'turn/start') {
      const turn: TurnSummary = {
        turn: event.data.turn,
        firstSeq: Math.min(seq, ...pending.map(prompt => prompt.seq)),
        startSeq: seq,
        endSeq: seq,
        startTime: event.time,
        endTime: undefined,
        ended: undefined,
        prompts: pending,
        assistantTail: '',
        toolCalls: 0,
        toolErrors: 0,
        tools: new Map(),
      }
      pending = []
      turns.push(turn)
      byNumber.set(turn.turn, turn)
      open = turn
    } else if (event.type === 'turn/end') {
      const turn = byNumber.get(event.data.turn)
      if (turn !== undefined) {
        turn.endSeq = seq
        turn.endTime = event.time
        turn.ended = event.data.reason.kind
      }
      if (open?.turn === event.data.turn) open = undefined
    } else {
      if (open !== undefined) open.endSeq = seq
      if (event.type === 'assistant/message') {
        const turn = byNumber.get(event.data.turn)
        const text = plainText(event.data.message.content)
        if (turn !== undefined && text.length > 0) turn.assistantTail = text
      } else if (event.type === 'tool/call') {
        const turn = byNumber.get(event.data.turn)
        if (turn !== undefined) {
          turn.toolCalls += 1
          turn.tools.set(event.data.name, (turn.tools.get(event.data.name) ?? 0) + 1)
        }
      } else if (event.type === 'tool/result' && event.data.message.isError === true) {
        const turn = byNumber.get(event.data.turn)
        if (turn !== undefined) turn.toolErrors += 1
      }
    }
  }
  return turns
}

/**
 * Index of the first event whose seq is at least `seq`.
 * @param events - raw events in ascending seq order.
 * @param seq - seq to locate.
 * @returns an index in `0..events.length`.
 */
export function lowerBound(events: readonly SessionEvent[], seq: number): number {
  let low = 0
  let high = events.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (Number(events[middle]!.seq) < seq) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Latest session title recorded in a log.
 * @param events - raw events.
 * @returns the title text, or `undefined` when the log has none.
 */
export function titleOf(events: readonly SessionEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if ((event.type as string) !== 'session/title') continue
    const title = (event.data as { title?: unknown }).title
    if (typeof title === 'string' && title.trim().length > 0) return title
  }
  return undefined
}
