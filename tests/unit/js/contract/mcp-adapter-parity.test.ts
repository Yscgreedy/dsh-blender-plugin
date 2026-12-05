/**
 * Contract parity between the DSH host tool registration (`plugin.apply`) and the
 * Antigravity/MCP adapter (`src/host/mcp-bridge.ts` + `antigravity/mcp-server.mjs`).
 */
import fs from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as plugin from '../../../../src/index'
import {
  callModelMcpTool,
  createMemoryAttachmentHost,
  listModelMcpTools,
  toMcpToolResult,
} from '../../../../src/host/mcp-bridge'
import { ALL_TOOL_SPECS } from '../../../../src/tools/registry'
import { startFakeBackend } from '../../../helpers/fake-backend.mjs'
import { createFakeContext } from '../../../helpers/fake-context'
import { pkgPath } from '../../../helpers/pkg'

type Backend = Awaited<ReturnType<typeof startFakeBackend>>

const CALLER = {
  hostId: 'test-mcp-host',
  dshSessionId: 'test-mcp-session',
  agentId: 'antigravity',
  role: 'main' as const,
}

let backend: Backend
let fake: ReturnType<typeof createFakeContext>

beforeAll(async () => {
  backend = await startFakeBackend()
  fake = createFakeContext()
  plugin.apply(fake.ctx, { autoStart: false, tui: false, port: backend.port })
})

afterAll(async () => {
  fake.dispose()
  await backend.close()
})

describe('MCP adapter parity with DSH host', () => {
  it('exposes the exact same 7 model tools in the same order with full parameter parity', () => {
    const dshTools = fake.tools
    const mcpTools = listModelMcpTools()

    expect(mcpTools.map((t) => t.name)).toEqual(dshTools.map((t) => t.name))
    expect(mcpTools).toHaveLength(7)

    for (let i = 0; i < ALL_TOOL_SPECS.length; i += 1) {
      const spec = ALL_TOOL_SPECS[i]
      const dsh = dshTools[i]
      const mcp = mcpTools[i]
      expect(mcp.description).toBe(dsh.description)

      const schema = mcp.inputSchema as {
        type: string
        properties: Record<string, { description?: string }>
        required?: string[]
      }
      expect(schema.type).toBe('object')
      expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(spec.parameters).sort())
      for (const [paramName, prop] of Object.entries(schema.properties)) {
        expect(prop.description, `${spec.name}.${paramName}`).toBeTruthy()
      }
      const expectedRequired = Object.entries(spec.parameters)
        .filter(([, def]) => def.required)
        .map(([k]) => k)
      expect(schema.required ?? []).toEqual(expectedRequired)
    }

    const op = mcpTools.find((t) => t.name === 'blender_op')!
    expect(op.description).toContain('39 family / 283 op')
    const job = mcpTools.find((t) => t.name === 'blender_job')!
    expect((job.inputSchema.properties as Record<string, unknown>).render).toBeDefined()
  })

  it('executes all 7 model tools through callModelMcpTool and attaches inline PNGs', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['blender_session', { action: 'list' }, 'SESSION list'],
      ['blender_tx', { op: 'list' }, 'TXN list ok'],
      ['blender_op', { action: 'plan', op: 'catalog' }, 'OP catalog'],
      ['blender_py', { code: 'x = 1', see: false }, 'PY ok'],
      ['blender_see', { max_size: 1024 }, 'SEE viewport'],
      ['blender_job', { action: 'list' }, 'RUN list'],
      ['blender_inspect', {}, 'INSPECT help'],
    ]

    for (const [name, args, expectedText] of cases) {
      const res = await callModelMcpTool(name, args, { port: backend.port, caller: CALLER })
      expect(res.isError, name).toBe(false)
      const joined = res.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
      expect(joined, name).toContain(expectedText)

      if (name === 'blender_see') {
        const img = res.content.find((b) => b.type === 'image')
        expect(img).toBeDefined()
        expect(img?.type === 'image' ? img.mimeType : '').toBe('image/png')
      }
    }
  })

  it('preserves structured session_required failure and legacyToolHint on unknown names', async () => {
    backend.setHandler('POST /lease', () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, sessions: [] }),
    }))
    try {
      const res = await callModelMcpTool(
        'blender_see',
        { max_size: 1024 },
        { port: backend.port, caller: CALLER },
      )
      expect(res.content[0]?.type).toBe('text')
      const envelope = JSON.parse(res.content[0].type === 'text' ? res.content[0].text : '{}')
      expect(envelope).toMatchObject({ ok: false, error: { code: 'session_required' } })
      const text = res.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
      expect(text).toContain('session_required')
      expect(text).toContain('blender_session')
    } finally {
      backend.setHandler('POST /lease', null)
    }

    const legacy = await callModelMcpTool(
      'blender_rt_see',
      {},
      { port: backend.port, caller: CALLER },
    )
    expect(legacy.isError).toBe(true)
    expect(legacy.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('blender_see'),
    })
  })

  it('enforces inline image count and byte limits in toMcpToolResult', async () => {
    const { ctx, savedImages } = createMemoryAttachmentHost()
    const svc = ctx.get('attachments') as {
      saveImage: (i: { data: Uint8Array; name: string }) => Promise<{ attachmentId: string }>
    }
    const refs = []
    for (let i = 0; i < 4; i += 1) {
      refs.push(await svc.saveImage({ data: new Uint8Array(64).fill(i + 1), name: `f${i}.png` }))
    }
    const res = toMcpToolResult({ text: 'ok', images: refs, isError: false }, savedImages, {
      maxImages: 2,
      maxInlineBytes: 1024,
    })
    expect(res.content.filter((b) => b.type === 'image')).toHaveLength(2)
    const last = res.content[res.content.length - 1]
    expect(last.type === 'text' ? last.text : '').toContain('已省略 2 张图片')
  })

  it('keeps antigravity/mcp-server.mjs free of duplicated model tool schemas or stale version', () => {
    const serverSrc = fs.readFileSync(pkgPath('antigravity', 'mcp-server.mjs'), 'utf8')
    expect(serverSrc).toContain('listModelMcpTools')
    expect(serverSrc).toContain('callModelMcpTool')
    expect(serverSrc).toContain('createGatewayLifecycle')
    expect(serverSrc).toContain('PLUGIN_VERSION')
    expect(serverSrc).not.toContain('38 family / 270 op')
    expect(serverSrc).not.toContain("'3.3.0'")
    expect(serverSrc).not.toContain("name: 'blender_session'")
    expect(serverSrc).not.toContain("name: 'blender_job'")
  })
})
