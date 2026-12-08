import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import * as Link from '@deepseek-ai/dsh-tool-session-link'

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5)

function entry(id: string, over: Partial<Link.Entry> = {}): Link.Entry {
  return {
    id: id as SessionId,
    title: undefined,
    cwd: undefined,
    createdAt: NOW,
    lastActiveAt: NOW,
    state: 'dormant',
    archived: false,
    origin: undefined,
    ...over,
  }
}

describe('resolveTarget', () => {
  const entries = [
    entry('session-aaaa-1', { title: 'Fix the login page', cwd: '/work/web', state: 'idle' }),
    entry('session-aaaa-2', { title: 'Write the API docs', cwd: '/work/docs' }),
    entry('session-bbbb-3', { title: 'Fix the login page', cwd: '/work/old', archived: true }),
    entry('session-cccc-4', { title: 'Sub task', origin: 'subagent' }),
    entry('session-dddd-5', { title: 'Database migration notes', cwd: '/work/db' }),
  ]
  const self = 'session-dddd-5' as SessionId

  it('takes an exact id even for a subagent or archived session', () => {
    expect(Link.resolveTarget(entries, 'session-cccc-4', self).id).toBe('session-cccc-4')
    expect(Link.resolveTarget(entries, 'session-bbbb-3', self).archived).toBe(true)
  })

  it('takes a unique id prefix of four or more characters', () => {
    expect(Link.resolveTarget(entries, 'session-bb', self).id).toBe('session-bbbb-3')
    expect(() => Link.resolveTarget(entries, 'session-aaaa', self)).toThrow('matches 2 sessions')
  })

  it('takes a title or a unique set of words, preferring unarchived ordinary sessions', () => {
    expect(Link.resolveTarget(entries, 'write the api docs', self).id).toBe('session-aaaa-2')
    expect(Link.resolveTarget(entries, 'login', self).id).toBe('session-aaaa-1')
    expect(Link.resolveTarget(entries, '/work/docs', self).id).toBe('session-aaaa-2')
    expect(() => Link.resolveTarget(entries, 'Sub task', self)).toThrow('no session matches')
  })

  it('names the candidates when a reference is ambiguous or unknown', () => {
    const twins = [entry('s-1', { title: 'Plan A' }), entry('s-2', { title: 'Plan B' })]
    expect(() => Link.resolveTarget(twins, 'plan', undefined)).toThrow(/s-1.*"Plan A".*\n.*s-2/s)
    expect(() => Link.resolveTarget(entries, 'zebra', self)).toThrow('session_find')
    expect(() => Link.resolveTarget(entries, '  ', self)).toThrow('must not be blank')
  })

  it('does not count the caller among ambiguous matches', () => {
    const pair = [entry('mine', { title: 'Notes' }), entry('theirs', { title: 'Notes' })]
    expect(Link.resolveTarget(pair, 'Notes', 'mine' as SessionId).id).toBe('theirs')
  })
})

describe('matchesQuery and describeEntry', () => {
  it('requires every word in the title, id or directory', () => {
    const one = entry('abc', { title: 'Release Notes', cwd: '/srv/app' })
    expect(Link.matchesQuery(one, 'release app')).toBe(true)
    expect(Link.matchesQuery(one, 'release zzz')).toBe(false)
    expect(Link.matchesQuery(one, '')).toBe(true)
  })

  it('flags the caller and the state', () => {
    const line = Link.describeEntry(entry('abc', { title: 'T', state: 'running', cwd: '/w' }), 'abc' as SessionId)
    expect(line).toBe('abc  "T"  [running, this is you]  /w')
    expect(Link.describeEntry(entry('x', { archived: true, origin: 'side' }))).toContain('(untitled)  [dormant, archived, side]')
  })
})

describe('PairRateLimit', () => {
  it('allows the count within a window and reports the wait afterwards', () => {
    const limit = new Link.PairRateLimit(2, 1000)
    expect(limit.take('a', 'b', 0)).toBe(0)
    expect(limit.take('a', 'b', 100)).toBe(0)
    expect(limit.take('a', 'b', 200)).toBe(800)
    expect(limit.take('b', 'a', 200)).toBe(0)
    expect(limit.take('a', 'b', 1001)).toBe(0)
  })
})

describe('composeMessage', () => {
  it('names the sender, marks it as an agent, and tells the target how to answer', () => {
    const text = Link.composeMessage(entry('me', { title: 'Backend', cwd: '/srv' }), 'me' as SessionId, 'run the tests')
    expect(text).toContain('Message from session me ("Backend"), working in /srv.')
    expect(text).toContain('not from the user')
    expect(text).toContain('run the tests')
    expect(text).toContain('session_message to="me"')
    expect(Link.composeMessage(undefined, 'me' as SessionId, 'hi')).toContain('Message from session me.')
  })
})

interface FakeAgent {
  id: string
  status: 'idle' | 'running'
  steered: unknown[]
  session: { readEvents(): Promise<unknown[]> }
  steer(message: unknown): void
  whenIdle(): Promise<void>
}

/** An agent that logs what it is sent and answers when asked to settle. */
function fakeAgent(id: string, options: { logs?: boolean; settles?: boolean; reply?: string } = {}): FakeAgent {
  const log: unknown[] = []
  const agent: FakeAgent = {
    id,
    status: 'idle',
    steered: [],
    session: { readEvents: () => Promise.resolve([...log]) },
    steer(message) {
      agent.steered.push(message)
      if (options.logs !== false) log.push({ type: 'user/message', seq: log.length, time: 0, data: message })
    },
    whenIdle() {
      if (options.settles === false) return new Promise<void>(() => {})
      log.push({ type: 'tool/call', seq: log.length, time: 0, data: { turn: 1, step: 1, callId: 'c', name: 'bash', arguments: '{}' } })
      log.push({ type: 'assistant/message', seq: log.length, time: 0, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: options.reply ?? 'done' }] } } })
      return Promise.resolve()
    },
  }
  return agent
}

interface World {
  run(tool: string, args: Record<string, unknown>, caller?: string): Promise<string>
  agents: Map<string, FakeAgent>
  archived: string[]
  names: string[]
}

/** Mount the plugin over a fake runtime: one live session (`me`), one idle peer, one dormant peer, one subagent. */
function world(config: Link.Config = {}): World {
  const tools = new Map<string, { name: string; execute(args: unknown, exec: unknown): Promise<string> }>()
  const archived: string[] = []
  const headers = new Map<string, SessionHeader>()
  const add = (id: string, over: Record<string, unknown> = {}) => {
    headers.set(id, { version: 4, id, createdAt: NOW, isSeeded: false, ...over } as unknown as SessionHeader)
  }
  add('me', { cwd: '/srv/me' })
  add('peer-live', { cwd: '/srv/peer' })
  add('peer-cold', { cwd: '/srv/cold' })
  add('worker', { origin: 'subagent' })
  add('old', {})
  archived.push('old')
  const titles: Record<string, string> = { me: 'Backend work', 'peer-live': 'Frontend work', 'peer-cold': 'Docs rewrite' }
  const liveIds = new Set(['me', 'peer-live', 'worker'])
  const agents = new Map<string, FakeAgent>([
    ['me', fakeAgent('me')],
    ['peer-live', fakeAgent('peer-live', { reply: 'frontend is ready' })],
    ['peer-cold', fakeAgent('peer-cold')],
  ])
  const ctx = {
    tools: { register: (tool: { name: string; execute(args: unknown, exec: unknown): Promise<string> }) => { tools.set(tool.name, tool) } },
    sessions: {
      get: (id: string) => liveIds.has(id) ? { header: headers.get(id), inheritedEventCount: 0, readEvents: () => Promise.resolve([]) } : undefined,
    },
    agents: { get: (id: string) => liveIds.has(id) ? { status: id === 'peer-live' ? 'running' : 'idle' } : undefined },
    sessionQuery: {
      listSessions: () => Promise.resolve([...headers.values()].map(header => ({ header }))),
      getListMetadata: () => ({ lastPromptAt: NOW + 5000 }),
      readSession: (id: string) => Promise.resolve({ session: headers.get(id), inheritedEventCount: 0, events: [] }),
    },
    sessionProjections: { snapshot: (live: { header: { id: string } }) => ({ values: { title: titles[live.header.id] } }) },
    get: () => ({ cachedSnapshot: (header: { id: string }) => ({ values: { title: titles[header.id], sessionListMetadata: { lastPromptAt: NOW + 1000 } } }), cachedPredecessorTitle: () => undefined }),
    workspaceRegistry: { archivedSessionIds: archived },
    sessionController: {
      resolveAgent: (id: string) => Promise.resolve(
        id === 'worker'
          ? { error: Object.assign(new Error('busy'), { code: 'session/agent-busy' }) }
          : agents.has(id) ? { agent: agents.get(id) } : { error: Object.assign(new Error('gone'), { code: 'session/not-found' }) },
      ),
    },
  } as unknown as Context
  Link.apply(ctx, config)
  const run = (tool: string, args: Record<string, unknown>, caller = 'me') =>
    tools.get(tool)!.execute(args, { agent: { id: caller }, signal: new AbortController().signal })
  return { run, agents, archived, names: [...tools.keys()] }
}

describe('session_find', () => {
  it('lists ordinary sessions newest activity first with state, hiding subagents and archived ones', async () => {
    const { run, names } = world()
    expect(names).toEqual(['session_find', 'session_status', 'session_message'])
    const out = await run('session_find', {})
    expect(out).toContain('3 sessions:')
    expect(out).toContain('me  "Backend work"  [idle, this is you]  /srv/me')
    expect(out).toContain('peer-live  "Frontend work"  [running]')
    expect(out).toContain('peer-cold  "Docs rewrite"  [dormant]')
    expect(out).not.toContain('worker')
    expect(out.indexOf('me  ')).toBeLessThan(out.indexOf('peer-cold'))
  })

  it('filters by words, state and archived, and limits the list', async () => {
    const { run } = world()
    expect(await run('session_find', { query: 'docs' })).toContain('1 session:')
    expect(await run('session_find', { state: 'running' })).toContain('peer-live')
    expect(await run('session_find', { state: 'running' })).not.toContain('peer-cold')
    expect(await run('session_find', { include_archived: true })).toContain('old')
    expect(await run('session_find', { limit: 1 })).toContain('showing 1')
    expect(await run('session_find', { query: 'zzz' })).toBe('No sessions match.')
  })
})

describe('session_status', () => {
  it('reports state, cwd and activity for a session found by title', async () => {
    const { run } = world()
    const out = await run('session_status', { session: 'frontend' })
    expect(out).toContain('Session peer-live "Frontend work" — running')
    expect(out).toContain('cwd: /srv/peer')
    expect(out).toContain('Turns: 0')
    expect(out).toContain('transcript_read session_id=peer-live tail=true')
  })
})

describe('session_message', () => {
  it('delivers an attributed relay message and returns at once by default', async () => {
    const { run, agents } = world()
    const out = await run('session_message', { to: 'Frontend', message: 'please rebuild the bundle' })
    expect(out).toContain('Delivered to session peer-live "Frontend work" (it was mid-turn and reads this at its next step)')
    const [sent] = agents.get('peer-live')!.steered as Array<{ role: string; source: Record<string, unknown>; content: Array<{ text: string }> }>
    expect(sent!.role).toBe('user')
    expect(sent!.source).toMatchObject({ kind: 'agent-message', form: 'relay', senderSessionId: 'me' })
    expect(sent!.content[0]!.text).toContain('Message from session me ("Backend work"), working in /srv/me')
    expect(sent!.content[0]!.text).toContain('please rebuild the bundle')
  })

  it('says a stored session has been woken', async () => {
    const out = await world().run('session_message', { to: 'peer-cold', message: 'wake up' })
    expect(out).toContain('stored on disk and has been woken')
  })

  it('waits for the reply when asked', async () => {
    const out = await world().run('session_message', { to: 'peer-live', message: 'status?', wait_seconds: 5 })
    expect(out).toContain('It finished its turn, 1 tool calls. Its reply:\nfrontend is ready')
  })

  it('reports a target still working after the wait', async () => {
    const w = world()
    w.agents.set('peer-live', fakeAgent('peer-live', { settles: false }))
    const out = await w.run('session_message', { to: 'peer-live', message: 'long job', wait_seconds: 1 })
    expect(out).toContain('Still working after 1s')
  })

  it('reports a message the target has not read yet', async () => {
    const w = world()
    w.agents.set('peer-live', fakeAgent('peer-live', { logs: false }))
    const out = await w.run('session_message', { to: 'peer-live', message: 'busy?', wait_seconds: 1 })
    expect(out).toContain('had not read the message within 1s')
  })

  it('refuses itself, archived, subagent and blank or oversized messages', async () => {
    const { run } = world({ maxMessageChars: 20 })
    await expect(run('session_message', { to: 'me', message: 'hi' })).rejects.toThrow('needs another session')
    await expect(run('session_message', { to: 'old', message: 'hi' })).rejects.toThrow('is archived')
    await expect(run('session_message', { to: 'worker', message: 'hi' })).rejects.toThrow('belongs to a subagent')
    await expect(run('session_message', { to: 'peer-live', message: '   ' })).rejects.toThrow('non-whitespace')
    await expect(run('session_message', { to: 'peer-live', message: 'x'.repeat(21) })).rejects.toThrow('the limit is 20')
    await expect(run('session_message', { to: 'nobody', message: 'hi' })).rejects.toThrow('no session matches')
  })

  it('reports a target the controller cannot open', async () => {
    const w = world()
    w.agents.delete('peer-cold')
    await expect(w.run('session_message', { to: 'peer-cold', message: 'hi' })).rejects.toThrow('gone')
  })

  it('stops a pair that keeps messaging within the window, and only that pair', async () => {
    const { run } = world({ rateLimitCount: 2 })
    await run('session_message', { to: 'peer-live', message: '1' })
    await run('session_message', { to: 'peer-live', message: '2' })
    await expect(run('session_message', { to: 'peer-live', message: '3' })).rejects.toThrow('2 messages to session peer-live within 300s')
    await expect(run('session_message', { to: 'peer-cold', message: '3' })).resolves.toContain('Delivered')
    await expect(run('session_message', { to: 'me', message: 'back' }, 'peer-live')).resolves.toContain('Delivered')
  })
})

describe('settings', () => {
  it('rejects unusable values', () => {
    expect(() => Link.resolveSettings({ maxWaitSeconds: 0 })).toThrow('maxWaitSeconds must be a positive integer')
    expect(Link.resolveSettings({}).rateLimitCount).toBe(12)
  })
})
