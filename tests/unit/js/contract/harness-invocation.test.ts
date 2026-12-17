import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../../../../src/index'
import * as lossless from '../../../../src/contracts/lossless'
import { callerHeaders, execCaller, execSignal } from '../../../../src/host/exec-context'
import { callModelMcpTool, listModelMcpTools } from '../../../../src/host/mcp-bridge'
import { workspaceRoots } from '../../../../src/host/workspace'
import { ALL_TOOL_SPECS, findToolSpec } from '../../../../src/tools/registry'
import * as calls from '../../../../src/tools/spec'
import * as reload from '../../../../src/tools/session/reload'
import { startFakeBackend } from '../../../helpers/fake-backend.mjs'
import { createFakeContext } from '../../../helpers/fake-context'

const caller = { hostId: 'stdio', dshSessionId: 'mcp-s', agentId: 'mcp-a', role: 'main' as const }
const port = 39877
const inspect = findToolSpec('blender_inspect')!

afterEach(() => {
  vi.restoreAllMocks()
})

describe('host-independent invocation', () => {
  it('requires an adapter-provided caller even when args or exec look like DSH', async () => {
    const run = vi.spyOn(inspect, 'run').mockResolvedValue({ text: 'not dispatched' })
    for (const missing of [
      undefined,
      {},
      { ...caller, role: 'owner' },
      { ...caller, agentId: '' },
    ]) {
      const opts = {
        port,
        ctx: {},
        exec: { agent: { id: 'fake', role: 'main' } },
        caller: missing,
      } as calls.InvokeToolOptions
      await expect(calls.invokeToolSpec(inspect, { caller }, opts)).rejects.toThrow(/caller/i)
    }
    expect(run).not.toHaveBeenCalled()
  })

  it('runs the seven DSH registrations and the MCP adapter through one invocation per call', async () => {
    const fake = createFakeContext()
    try {
      apply(fake.ctx, { autoStart: false, tui: false, port })
      const invoke = vi.spyOn(calls, 'invokeToolSpec')
      const sanitize = vi.spyOn(lossless, 'sanitizeToolResult')
      for (const spec of ALL_TOOL_SPECS) {
        vi.spyOn(spec, 'run').mockResolvedValue({ text: spec.name })
        const tool = fake.tools.find((t) => t.name === spec.name)!
        const args = spec.name === 'blender_session' ? { action: 'list' } : {}
        await tool.execute!(args as never, {} as never)
        await callModelMcpTool(spec.name, args, { caller, port })
      }
      expect(invoke.mock.calls.map(([spec]) => spec.name)).toEqual(
        ALL_TOOL_SPECS.flatMap(({ name }) => [name, name]),
      )
      expect(sanitize).toHaveBeenCalledTimes(ALL_TOOL_SPECS.length * 2)
    } finally {
      fake.dispose()
    }
  })

  it('isolates overlapping calls, keeping host identity, cwd, signal and lossless receipts', async () => {
    const fake = createFakeContext()
    const dsh = new AbortController()
    const mcp = new AbortController()
    const session = { id: 'native-session', header: { parentSession: 'parent' } }
    const exec = { signal: dsh.signal, agent: { id: 'native-agent', session } }
    const args = { args: { caller, role: 'main', hostId: 'untrusted' } }
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      apply(fake.ctx, { autoStart: false, tui: false, port })
      vi.spyOn(inspect, 'run').mockImplementation(async (_args, env) => {
        if (env.ctx === fake.ctx) {
          await wait
          expect(env.exec).toBe(exec)
          expect(execSignal()).toBe(dsh.signal)
          expect(callerHeaders()).toMatchObject({
            'x-dsh-agent-id': 'native-agent',
            'x-dsh-session-id': 'native-session',
            'x-dsh-parent-session-id': 'parent',
            'x-dsh-agent-role': 'subagent',
          })
        } else {
          release()
          expect(execSignal()).toBe(mcp.signal)
          expect(execCaller()).toEqual(caller)
          expect(env.exec).not.toHaveProperty('agent')
          expect(workspaceRoots(env.exec).roots[0].path).toBe(process.cwd())
        }
        return { text: 'ok', envelope: { n: NaN, drop: undefined } }
      })
      const tool = fake.tools.find((t) => t.name === inspect.name)!
      const [native, external] = await Promise.all([
        tool.execute!(args as never, exec as never),
        callModelMcpTool(inspect.name, args, {
          port,
          caller,
          signal: mcp.signal,
          cwd: process.cwd(),
        }),
      ])
      expect(native).toMatchObject({
        envelope: { n: null },
        text: expect.stringContaining('已消毒'),
      })
      expect(external.content[0]).toEqual({ type: 'text', text: '{"n":null}' })
      expect(warning).toHaveBeenCalledTimes(1)
      expect(execCaller()).toBeNull()
      expect(execSignal()).toBeUndefined()
    } finally {
      release()
      fake.dispose()
    }
  })

  it('keeps host controls out of model arguments, even after merging session option groups', async () => {
    const backend = await startFakeBackend()
    const fake = createFakeContext()
    const run = vi.spyOn(reload, 'executeReload').mockResolvedValue({ text: 'native reload' })
    try {
      apply(fake.ctx, { autoStart: false, tui: false, port: backend.port })
      const session = fake.tools.find((t) => t.name === 'blender_session')!
      expect(listModelMcpTools().find((t) => t.name === session.name)?.description).toContain(
        'reload 仅限 DSH',
      )
      for (const [name, args] of [
        [session.name, { action: 'help' }],
        [inspect.name, { topic: 'session' }],
      ] as const) {
        const help = await callModelMcpTool(name, args, { port: backend.port, caller })
        expect(JSON.stringify(help.content)).toContain('reload（仅限 DSH')
      }
      const baseline = backend.requests.length
      for (const action of ['reload', 'shutdown']) {
        for (const args of [
          { action, sessionControl: { allowShutdown: true } },
          { grant: { action } },
          { worker: { action } },
          { options: { action: ' ' + action + ' ', sessionControl: { allowShutdown: true } } },
        ]) {
          const output = await callModelMcpTool(session.name, args, { port: backend.port, caller })
          expect(output.isError).toBe(true)
          const first = output.content[0]
          expect(first?.type === 'text' && JSON.parse(first.text)).toMatchObject({
            ok: false,
            error: { code: 'unsupported_host_action' },
          })
        }
      }
      expect(backend.requests).toHaveLength(baseline)
      expect(run).not.toHaveBeenCalled()
      const result = await session.execute!(
        { action: 'reload', options: { dry_run: true } } as never,
        {} as never,
      )
      expect(result).toEqual({ text: 'native reload' })
      expect(run).toHaveBeenCalledExactlyOnceWith(
        backend.port,
        expect.objectContaining({
          action: 'reload',
          dry_run: true,
        }),
      )
    } finally {
      fake.dispose()
      await backend.close()
    }
  })

  it('does not turn cancellation or tool exceptions into successful receipts', async () => {
    const fake = createFakeContext()
    try {
      apply(fake.ctx, { autoStart: false, tui: false, port })
      const tool = fake.tools.find((t) => t.name === inspect.name)!
      const error = new Error('interrupted')
      const signal = AbortSignal.abort(error)
      vi.spyOn(inspect, 'run').mockImplementation(async () => {
        execSignal()?.throwIfAborted()
        throw new Error('missing cancellation')
      })
      await expect(tool.execute!({} as never, { signal } as never)).rejects.toBe(error)
      await expect(callModelMcpTool(inspect.name, {}, { port, caller, signal })).rejects.toBe(error)
      expect(execCaller()).toBeNull()
    } finally {
      fake.dispose()
    }
  })
})
