/**
 * The kernel service passes the calling Agent through to the backend. The
 * Python backend keys one kernel per conversation on it; without it every chat
 * and subagent shared one process and one serialized queue.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { KernelRuntime } from '../src/index.ts'
import type { KernelExecuteRequest, KernelExecuteResult, KernelProvider } from '../src/index.ts'

describe('execute', () => {
  it('forwards the calling agent and its context to the backend', async () => {
    const seen: KernelExecuteRequest[] = []
    const provider: KernelProvider = {
      id: 'recording',
      available: () => true,
      execute: async (request) => {
        seen.push(request)
        return { output: '', outcome: 'ok', restarted: false } as KernelExecuteResult
      },
      restart: async () => {},
      names: async () => [],
    }
    const ctx = new Context()
    const kernel = new KernelRuntime(ctx)
    kernel.registerProvider(provider)
    const agent = { id: 'chat-a', session: { id: 'chat-a' } } as KernelExecuteRequest['agent']
    await kernel.execute({ code: 'x', agent, agentCtx: ctx })
    expect(seen[0]?.agent).toBe(agent)
    expect(seen[0]?.agentCtx).toBe(ctx)
  })
})
