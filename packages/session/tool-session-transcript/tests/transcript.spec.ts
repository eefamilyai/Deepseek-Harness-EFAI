import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import * as Transcript from '@deepseek-ai/dsh-tool-session-transcript'

/** A hand-built log: one turn, a compaction over it, then a second turn. */
function events(): SessionEvent[] {
  const text = (value: string) => [{ type: 'text', text: value }]
  const source = { kind: 'user' }
  const list = [
    { type: 'system/message', data: { turn: 0, step: 0, message: { id: 's', role: 'system', content: text('SYSTEM PROMPT'), source: { kind: 'system-prompt' } } }, surfaceOp: 'append' },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: text('please list the files'), source }, surfaceOp: 'append' },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [...text('listing'), { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }], source: { kind: 'model' } } }, surfaceOp: 'append' },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"command":"ls"}' } },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { id: 't1', role: 'tool', toolCallId: 'call-1', content: text(`a.txt\n${'x'.repeat(3000)}\nz.txt`), source: { kind: 'tool' } } }, surfaceOp: 'append' },
    { type: 'assistant/message', data: { turn: 1, step: 2, message: { id: 'a2', role: 'assistant', content: text('There are two files.'), source: { kind: 'model' } } }, surfaceOp: 'append' },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'complete' } } },
    { type: 'user/message', data: { id: 'u2', role: 'user', content: text('thanks, now delete a.txt'), source: { kind: 'agent-message', form: 'relay', senderSessionId: 'peer-1' } }, surfaceOp: 'append' },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'assistant/message', data: { turn: 2, step: 1, message: { id: 'a3', role: 'assistant', content: text('Deleting.'), source: { kind: 'model' } } }, surfaceOp: 'append' },
    { type: 'tool/call', data: { turn: 2, step: 1, callId: 'call-2', name: 'bash', arguments: '{}' } },
    { type: 'tool/result', data: { turn: 2, step: 1, message: { id: 't2', role: 'tool', toolCallId: 'call-2', isError: true, content: text('permission denied'), source: { kind: 'tool' } }, error: { name: 'Denied', code: 'E_DENIED', reason: 'no' } }, surfaceOp: 'append' },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'complete' } } },
    { type: 'user/message', data: { id: 'c1', role: 'user', content: text('SUMMARY of the first turn'), source: { kind: 'compaction' } }, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 7 } },
    { type: 'session/title', data: { title: 'File cleanup', messageSeqs: [1], source: 'user' } },
  ]
  return list.map((event, seq) => ({ ...event, seq, time: Date.UTC(2026, 0, 2, 3, 4, seq) } as unknown as SessionEvent))
}

const header = { version: 4, id: 'session-self', createdAt: Date.UTC(2026, 0, 2), cwd: '/work', isSeeded: false } as unknown as SessionHeader

function log(live = true): Transcript.SessionLog {
  return Transcript.analyze(header, events(), 0, live)
}

const settings = Transcript.resolveSettings({})

describe('foldSurface', () => {
  it('marks events replaced by a compaction and keeps the replacing node current', () => {
    const { state, replaced } = Transcript.foldSurface(events())
    expect(state.get(0)).toBe('current')
    for (const seq of [1, 4, 6, 7]) expect(state.get(seq)).toBe('compacted')
    for (const seq of [9, 11, 13, 15]) expect(state.get(seq)).toBe('current')
    expect(replaced.get(15)).toEqual([1, 4, 6, 7])
  })

  it('treats a range that is not on the surface as an append', () => {
    const odd = events().slice(0, 2)
    odd.push({ type: 'user/message', seq: 2, time: 0, data: { id: 'x', role: 'user', content: [], source: { kind: 'user' } }, surfaceOp: { op: 'replace', startSeq: 90, endSeq: 91 } } as unknown as SessionEvent)
    expect(Transcript.foldSurface(odd).state.get(2)).toBe('current')
  })
})

describe('buildTurns', () => {
  it('attaches a prompt logged before turn/start and counts tools', () => {
    const turns = Transcript.buildTurns(events())
    expect(turns.map(turn => turn.turn)).toEqual([1, 2])
    expect(turns[0]).toMatchObject({ firstSeq: 1, startSeq: 2, ended: 'complete', toolCalls: 1, assistantTail: 'There are two files.' })
    expect(turns[0]!.prompts[0]).toMatchObject({ from: 'user', text: 'please list the files' })
    expect(turns[1]!.prompts[0]).toMatchObject({ from: 'session peer-1' })
    expect(turns[1]).toMatchObject({ toolErrors: 1 })
    expect(turns[1]!.tools.get('bash')).toBe(1)
  })

  it('leaves a turn open when the log ends inside it', () => {
    const cut = events().slice(0, 5)
    expect(Transcript.buildTurns(cut)[0]!.ended).toBeUndefined()
  })
})

describe('rendering', () => {
  it('labels tool results with the tool name and flags errors', () => {
    const all = events()
    const names = Transcript.toolNameIndex(all)
    const failed = Transcript.describeEvent(all[13]!, names, { reasoning: false, argumentChars: 100 })
    expect(failed.label).toContain('tool result bash ERROR')
    expect(failed.body).toContain('Denied/E_DENIED: no')
  })

  it('shows assistant tool calls and hides reasoning unless asked', () => {
    const all = events()
    const message = structuredClone(all[4]!) as unknown as { data: { message: { content: unknown[] } } }
    message.data.message.content.unshift({ type: 'reasoning', text: 'secret thought' })
    const hidden = Transcript.describeEvent(message as unknown as SessionEvent, new Map(), { reasoning: false, argumentChars: 100 })
    expect(hidden.body).toContain('→ bash({"command":"ls"})')
    expect(hidden.body).not.toContain('secret thought')
    const shown = Transcript.describeEvent(message as unknown as SessionEvent, new Map(), { reasoning: true, argumentChars: 100 })
    expect(shown.body).toContain('[reasoning] secret thought')
  })

  it('cuts the middle of a long body and says how much', () => {
    const cut = Transcript.truncateMiddle('a'.repeat(100) + 'b'.repeat(100), 50)
    expect(cut.omitted).toBe(150)
    expect(cut.text.startsWith('a'.repeat(35))).toBe(true)
    expect(cut.text.endsWith('b'.repeat(15))).toBe(true)
    expect(cut.text).toContain('150 chars omitted')
    expect(Transcript.truncateMiddle('short', 50)).toEqual({ text: 'short', omitted: 0 })
  })

  it('matches type filters by prefix', () => {
    expect(Transcript.matchesTypes('tool/result', ['tool'])).toBe(true)
    expect(Transcript.matchesTypes('tool/result', ['tool/call'])).toBe(false)
    expect(Transcript.matchesTypes('user/message', ['user/message'])).toBe(true)
    expect(Transcript.matchesTypes('turn/start', ['tur'])).toBe(false)
  })
})

describe('transcript_outline', () => {
  it('summarizes size, compaction and every turn', () => {
    const out = Transcript.renderOutline(log(), Transcript.analyze(header, [], 0, true).header.id, {}, 30)
    expect(out).toContain('Session session-self "File cleanup" (this session)')
    expect(out).toContain('replaced 4 events (#1–#7)')
    expect(out).toContain('T1 #1–#8')
    expect(out).toContain('bash×1')
    expect(out).toContain('reply: "There are two files."')
    expect(out).toContain('T2')
    expect(out).toContain('session peer-1: "thanks, now delete a.txt"')
    expect(out).toContain('(1 failed)')
  })

  it('pages turns with from_turn and points at the rest', () => {
    const latest = Transcript.renderOutline(log(), undefined, {}, 1)
    expect(latest).toContain('Turns 2–2 of 2 (earlier: from_turn=1)')
    expect(latest).not.toContain('T1 ')
    const first = Transcript.renderOutline(log(), undefined, { from_turn: 1 }, 1)
    expect(first).toContain('later: from_turn=2')
    expect(Transcript.renderOutline(log(), undefined, { from_turn: 9 }, 5)).toContain('No turns at or after 9')
  })
})

describe('transcript_read', () => {
  it('reads a turn including the prompt logged before it, marking compacted events', () => {
    const out = Transcript.renderRead(log(), undefined, { turn: 1 }, settings)
    expect(out).toContain('#1 2026-01-02 03:04:01Z user (from user) [compacted]')
    expect(out).toContain('please list the files')
    expect(out).toContain('→ bash({"command":"ls"})')
    expect(out).toContain('tool result bash [call-1] [compacted]')
    expect(out).not.toContain('SYSTEM PROMPT')
    expect(out).not.toContain('thanks, now delete')
  })

  it('shortens long bodies and says how to read one whole', () => {
    const out = Transcript.renderRead(log(), undefined, { from_seq: 6, to_seq: 6, max_chars: 100 }, settings)
    expect(out).toContain('chars omitted')
    expect(out).toContain('1 event bodies were shortened to 100 characters')
    const whole = Transcript.renderRead(log(), undefined, { from_seq: 6, to_seq: 6, max_chars: 5000 }, settings)
    expect(whole).not.toContain('chars omitted')
  })

  it('continues from the next event when the limit stops the read', () => {
    const out = Transcript.renderRead(log(), undefined, { limit: 2 }, settings)
    expect(out).toContain('Showing 2 of')
    expect(out).toMatch(/More events: call transcript_read with from_seq=\d+/)
  })

  it('reads backwards with tail and offers the earlier part', () => {
    const out = Transcript.renderRead(log(), undefined, { tail: true, limit: 2, types: ['user'] }, settings)
    expect(out).toContain('SUMMARY of the first turn')
    expect(out).toContain('thanks, now delete a.txt')
    expect(out).not.toContain('please list the files')
    expect(out).toContain('Earlier events: call transcript_read with tail=true and to_seq=')
  })

  it('shows hidden event kinds when they are named', () => {
    const out = Transcript.renderRead(log(), undefined, { types: ['system', 'step'] }, settings)
    expect(out).toContain('SYSTEM PROMPT')
    expect(out).toContain('step/start turn 1 step 1')
  })

  it('stops at the response budget but always returns one event', () => {
    const tight = Transcript.resolveSettings({ responseChars: 10 })
    const out = Transcript.renderRead(log(), undefined, { types: ['user'] }, tight)
    expect(out).toContain('Showing 1 of 3')
  })

  it('reports an empty selection and rejects bad arguments', () => {
    expect(Transcript.renderRead(log(), undefined, { from_seq: 500 }, settings)).toContain('No matching events')
    expect(() => Transcript.renderRead(log(), undefined, { turn: 7 }, settings)).toThrow('no turn 7; turns run 1–2')
    expect(() => Transcript.renderRead(log(), undefined, { limit: 0 }, settings)).toThrow('limit must be a positive integer')
    expect(() => Transcript.renderRead(log(), undefined, { from_seq: -1 }, settings)).toThrow('from_seq must be a non-negative integer')
  })
})

describe('transcript_search', () => {
  it('finds text in compacted events and marks them', () => {
    const out = Transcript.renderSearch(log(), undefined, { query: 'LIST THE FILES' }, settings)
    expect(out).toContain('1 matching event')
    expect(out).toContain('#1 2026-01-02 03:04:01Z user (from user) [compacted]')
    expect(out).toContain('«list the files»')
  })

  it('searches tool names and results, and takes a regular expression', () => {
    const literal = Transcript.renderSearch(log(), undefined, { query: 'permission denied' }, settings)
    expect(literal).toContain('tool result bash ERROR')
    const regex = Transcript.renderSearch(log(), undefined, { query: 'delet\\w+', regex: true }, settings)
    expect(regex).toContain('2 matching events')
  })

  it('honors case sensitivity, ranges and the limit', () => {
    expect(Transcript.renderSearch(log(), undefined, { query: 'THANKS', case_sensitive: true }, settings)).toContain('No event matches')
    expect(Transcript.renderSearch(log(), undefined, { query: 'files', to_seq: 3 }, settings)).toContain('1 matching event')
    const limited = Transcript.renderSearch(log(), undefined, { query: 'a', limit: 1 }, settings)
    expect(limited).toContain('showing the first 1')
    expect(limited).toMatch(/More matches: call transcript_search again with from_seq=\d+/)
  })

  it('skips turn markers and system prompts unless the kinds are named', () => {
    expect(Transcript.renderSearch(log(), undefined, { query: 'SYSTEM PROMPT' }, settings)).toContain('No event matches')
    expect(Transcript.renderSearch(log(), undefined, { query: 'SYSTEM PROMPT', types: ['system'] }, settings)).toContain('1 matching event')
  })

  it('rejects an empty query and an invalid pattern', () => {
    expect(() => Transcript.renderSearch(log(), undefined, { query: '' }, settings)).toThrow('query must not be empty')
    expect(() => Transcript.renderSearch(log(), undefined, { query: '(', regex: true }, settings)).toThrow('not a valid regular expression')
  })
})

describe('settings', () => {
  it('rejects unusable values', () => {
    expect(() => Transcript.resolveSettings({ eventChars: 0 })).toThrow('eventChars must be a positive integer')
    expect(() => Transcript.resolveSettings({ defaultLimit: 500 })).toThrow('defaultLimit exceeds maxLimit')
    expect(() => Transcript.resolveSettings({ eventChars: 200_000 })).toThrow('eventChars exceeds maxEventChars')
    expect(() => Transcript.resolveSettings({ cacheSeconds: -1 })).toThrow('cacheSeconds')
  })
})

interface Registered {
  name: string
  execute(args: unknown, exec: unknown): Promise<string>
}

/** Mount the plugin on a fake context holding one live session and one stored one. */
function mount(config: Transcript.Config = {}) {
  const tools = new Map<string, Registered>()
  const stored = { session: { ...header, id: 'session-stored-1' }, inheritedEventCount: 0, events: events().slice(0, 9) }
  const ctx = {
    tools: { register: (tool: Registered) => { tools.set(tool.name, tool) } },
    sessions: { get: (id: string) => id === 'session-self' ? { header, inheritedEventCount: 0, readEvents: () => Promise.resolve(events()) } : undefined },
    sessionQuery: {
      readSession: (id: string) => id === 'session-stored-1' ? Promise.resolve(stored) : Promise.reject(new Error('not found')),
      listSessions: () => Promise.resolve([{ header }, { header: stored.session }, { header: { ...header, id: 'session-stored-2' } }]),
    },
  } as unknown as Context
  Transcript.apply(ctx, config)
  const exec = { agent: { id: 'session-self' }, signal: new AbortController().signal }
  const run = (tool: string, args: Record<string, unknown>) => tools.get(tool)!.execute(args, exec)
  return { tools, run }
}

describe('tools', () => {
  it('registers the three tools', () => {
    expect([...mount().tools.keys()]).toEqual(['transcript_outline', 'transcript_read', 'transcript_search'])
  })

  it('reads the caller\'s own session by default', async () => {
    const { run } = mount()
    expect(await run('transcript_outline', {})).toContain('(this session)')
    expect(await run('transcript_read', { turn: 2 })).toContain('delete a.txt')
    expect(await run('transcript_search', { query: 'summary' })).toContain('SUMMARY')
  })

  it('reads another session by id, by prefix, and refuses unknown or ambiguous ones', async () => {
    const { run } = mount()
    expect(await run('transcript_outline', { session_id: 'session-stored-1' })).toContain('Session session-stored-1')
    expect(await run('transcript_outline', { session_id: 'session-stored-1' })).toContain('stored')
    await expect(run('transcript_outline', { session_id: 'nope' })).rejects.toThrow('no session has id "nope"')
    await expect(run('transcript_outline', { session_id: 'session-st' })).rejects.toThrow('matches 2 sessions')
    await expect(run('transcript_outline', { session_id: ' ' })).resolves.toContain('(this session)')
  })

  it('can be limited to the caller\'s own session', async () => {
    const { run } = mount({ crossSession: false })
    await expect(run('transcript_outline', { session_id: 'session-stored-1' })).rejects.toThrow('crossSession=false')
    expect(await run('transcript_outline', { session_id: 'session-self' })).toContain('(this session)')
  })

  it('needs a calling session to default the target', async () => {
    const { tools } = mount()
    await expect(tools.get('transcript_outline')!.execute({}, { signal: new AbortController().signal })).rejects.toThrow('needs a calling session')
  })
})
