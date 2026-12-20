/**
 * End-to-end: seam round trips from many threads, and from a harness that does
 * not answer.
 *
 * Runs the REAL `kernel_child.py`. The seam client once read fd 3 under one
 * process-wide lock with no working timeout: a request the harness never
 * answered held that lock forever, so every later seam call in that kernel
 * (tools.*, session helpers, run_process) hung until the kernel was killed.
 * Worker threads of a cell could not reach the seam at all.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KernelChild } from '../src/child.ts'
import type { SeamRequest } from '../src/seam.ts'
import { resolvePython } from '../src/index.ts'

const KERNEL = join(import.meta.dirname, '..', '..', '..', '..', 'python', 'kiln', 'runtime', 'kernel_child.py')

const python = await resolvePython()
// Skipped rather than failed where no interpreter exists: an environment fact, not a defect.
const describeE2E = python === undefined ? describe.skip : describe

const children: KernelChild[] = []
afterEach(async () => {
  for (const child of children.splice(0)) await child.kill()
})

/**
 * A kernel whose seam requests are answered by a script: `tools.call` for
 * `hang` is never answered, every other tool call echoes its name, and every
 * other op answers with an empty list.
 */
function open(): KernelChild {
  const child = new KernelChild({ python: python ?? 'python3', script: KERNEL, cwd: process.cwd(), env: {} })
  children.push(child)
  child.seamHandler = (seam: SeamRequest): void => {
    const args = (seam as { args?: { name?: unknown } }).args
    if (seam.op === 'tools.call') {
      if (args?.name === 'hang') return
      child.sendSeamResponse({ id: seam.id, ok: true, value: { isError: false, value: `ran ${String(args?.name)}`, content: [] } })
      return
    }
    child.sendSeamResponse({ id: seam.id, ok: true, value: [] })
  }
  return child
}

async function run(child: KernelChild, code: string, timeoutMs = 30_000): Promise<{ out: string; error: string | null; backgrounded: boolean }> {
  const frame = await child.nextFrame(child.send(code, timeoutMs))
  return { out: frame.out ?? '', error: frame.error ?? null, backgrounded: frame.backgrounded === true }
}

describeE2E('seam round trips', () => {
  it('serves tool calls from a cell\'s worker threads', async () => {
    const child = open()
    const { out, error } = await run(child, [
      'from concurrent.futures import ThreadPoolExecutor',
      'with ThreadPoolExecutor(8) as pool:',
      '    got = list(pool.map(lambda i: tools.echo({"i": i}), range(16)))',
      'print(len(got), sorted(set(got)))',
    ].join('\n'))
    expect(error).toBeNull()
    expect(out.trim()).toBe("16 ['ran echo']")
  }, 60_000)

  it('times out an unanswered request and leaves the seam usable', async () => {
    const child = open()
    const first = await run(child, [
      'import time',
      't = time.monotonic()',
      'try:',
      '    tools.hang({}, timeout=2)',
      'except ToolCallError as e:',
      '    print("raised", "did not answer" in str(e))',
      'print("waited", round(time.monotonic() - t))',
    ].join('\n'))
    expect(first.backgrounded).toBe(false)
    expect(first.out).toContain('raised True')
    expect(first.out).toMatch(/waited [23]\b/)
    // The next call is answered at once: nothing is left holding the transport.
    const second = await run(child, 'print(tools.echo({}, timeout=5))', 10_000)
    expect(second.out.trim()).toBe('ran echo')
  }, 60_000)

  it('refuses a request at once when no cell is being awaited', async () => {
    const child = open()
    await run(child, 'pass')
    child.seamHandler = undefined
    const { out } = await run(child, [
      'try:',
      '    tools.echo({}, timeout=20)',
      'except ToolCallError as e:',
      '    print("refused", "foreground cell" in str(e))',
    ].join('\n'), 10_000)
    expect(out.trim()).toBe('refused True')
  }, 60_000)
})
