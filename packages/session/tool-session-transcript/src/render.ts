/**
 * Turn raw session events into compact, model-readable transcript text.
 * @module @deepseek-ai/dsh-tool-session-transcript/render
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { blocksText, sourceLabel } from './model.ts'
import type { SurfaceState } from './model.ts'

/** What one event is called and says, before truncation. */
export interface Described {
  /** Short description, e.g. `assistant turn 3 step 1`. */
  readonly label: string
  /** The event's content as text; empty when the label says everything. */
  readonly body: string
}

/** Options for {@link describeEvent}. */
export interface DescribeOptions {
  /** Include assistant reasoning text. */
  readonly reasoning: boolean
  /** Longest tool-call argument text shown inside an assistant message. */
  readonly argumentChars: number
}

/** Event types shown when the caller names no `types` filter. */
const DEFAULT_VISIBLE = new Set([
  'user/message',
  'assistant/message',
  'tool/result',
  'turn/start',
  'turn/end',
  'compaction/summary',
  'todo/write',
  'session/title',
])

/**
 * Whether an event type is part of the default transcript view.
 * @param type - session event type.
 * @returns false for protocol noise such as steps, request headers and system prompts.
 */
export function isDefaultVisible(type: string): boolean {
  return DEFAULT_VISIBLE.has(type)
}

/**
 * Match an event type against a caller's filter list. A filter matches the exact type or any type
 * under its prefix, so `tool` selects `tool/call` and `tool/result`.
 * @param type - session event type.
 * @param filters - filter entries; an empty list matches nothing.
 * @returns whether any entry selects the type.
 */
export function matchesTypes(type: string, filters: readonly string[]): boolean {
  return filters.some(filter => type === filter || type.startsWith(`${filter}/`))
}

/** Compact JSON for events with no dedicated rendering. */
function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch (error) {
    return `[unserializable: ${error instanceof Error ? error.message : String(error)}]`
  }
}

/**
 * Describe one event.
 * @param event - raw event.
 * @param names - tool call id to tool name, from `toolNameIndex`.
 * @param options - reasoning and argument length options.
 * @returns the event's label and body text.
 */
export function describeEvent(
  event: SessionEvent,
  names: ReadonlyMap<string, string>,
  options: DescribeOptions,
): Described {
  switch (event.type) {
    case 'turn/start':
      return { label: `turn ${event.data.turn} start`, body: '' }
    case 'turn/end': {
      const kind = event.data.reason.kind
      return {
        label: `turn ${event.data.turn} end: ${kind}`,
        body: kind === 'error' || kind === 'aborted' ? json(event.data.reason) : '',
      }
    }
    case 'step/start':
    case 'step/end':
      return { label: `${event.type} turn ${event.data.turn} step ${event.data.step}`, body: '' }
    case 'user/message':
      return {
        label: `user (from ${sourceLabel(event.data.source)})`,
        body: blocksText(event.data.content, { toolCalls: false }),
      }
    case 'developer/message':
      return { label: 'developer', body: blocksText(event.data.message.content, { toolCalls: false }) }
    case 'system/message':
      return { label: 'system prompt', body: blocksText(event.data.message.content, { toolCalls: false }) }
    case 'assistant/message':
      return {
        label: `assistant turn ${event.data.turn} step ${event.data.step}${event.data.interrupted === true ? ' (interrupted)' : ''}`,
        body: blocksText(event.data.message.content, {
          reasoning: options.reasoning,
          argumentChars: options.argumentChars,
        }),
      }
    case 'assistant/attempt':
      return { label: `assistant attempt turn ${event.data.turn} step ${event.data.step} (nothing committed)`, body: '' }
    case 'tool/call':
      return {
        label: `tool call ${event.data.name} [${String(event.data.callId)}]`,
        body: event.data.arguments,
      }
    case 'tool/result': {
      const message = event.data.message
      const name = names.get(String(message.toolCallId)) ?? 'unknown tool'
      const failure = event.data.error
      const lines = [blocksText(message.content, { toolCalls: false })]
      if (failure !== undefined) lines.push(`[${failure.name}/${failure.code}${failure.reason === undefined ? '' : `: ${failure.reason}`}]`)
      return {
        label: `tool result ${name}${message.isError === true ? ' ERROR' : ''} [${String(message.toolCallId)}]`,
        body: lines.filter(line => line.length > 0).join('\n'),
      }
    }
    default: {
      const data: unknown = event.data
      // `compaction/summary` is declared by the compaction package, which this one does not import.
      if ((event.type as string) === 'compaction/summary' && typeof data === 'object' && data !== null) {
        const record = data as { summary?: unknown; shadowedSeqs?: unknown }
        const count = Array.isArray(record.shadowedSeqs) ? record.shadowedSeqs.length : undefined
        const body = Array.isArray(record.summary)
          ? blocksText(record.summary as Parameters<typeof blocksText>[0], { toolCalls: false })
          : json(data)
        return { label: `compaction summary${count === undefined ? '' : ` (replaced ${count} events)`}`, body }
      }
      return { label: event.type, body: data === undefined ? '' : json(data) }
    }
  }
}

/** UTC timestamp to the second. */
export function formatTime(time: number): string {
  return `${new Date(time).toISOString().slice(0, 19).replace('T', ' ')}Z`
}

/**
 * Cut a long text in the middle, keeping its start and end, which is where prompts state their ask
 * and tool output reports its outcome.
 * @param text - text to bound.
 * @param limit - longest result body, in characters.
 * @returns the bounded text and the number of characters dropped.
 */
export function truncateMiddle(text: string, limit: number): { text: string; omitted: number } {
  if (text.length <= limit) return { text, omitted: 0 }
  const head = Math.ceil(limit * 0.7)
  const tail = Math.max(0, limit - head)
  const omitted = text.length - head - tail
  return {
    text: `${text.slice(0, head)}\n… [${omitted} chars omitted] …\n${tail === 0 ? '' : text.slice(-tail)}`,
    omitted,
  }
}

/** Header line shared by reading and searching. */
export function eventHeader(event: SessionEvent, label: string, state: SurfaceState | undefined): string {
  return `#${Number(event.seq)} ${formatTime(event.time)} ${label}${state === 'compacted' ? ' [compacted]' : ''}`
}

/**
 * Render one event as a header line and an indented body.
 * @param event - raw event.
 * @param described - label and body from {@link describeEvent}.
 * @param state - surface state, when the event is a surface node.
 * @param limit - longest body in characters.
 * @returns the text block and the number of characters dropped from the body.
 */
export function formatEvent(
  event: SessionEvent,
  described: Described,
  state: SurfaceState | undefined,
  limit: number,
): { text: string; omitted: number } {
  const header = eventHeader(event, described.label, state)
  if (described.body.length === 0) return { text: header, omitted: 0 }
  const cut = truncateMiddle(described.body, limit)
  const body = cut.text.split('\n').map(line => `  ${line}`).join('\n')
  return { text: `${header}\n${body}`, omitted: cut.omitted }
}
