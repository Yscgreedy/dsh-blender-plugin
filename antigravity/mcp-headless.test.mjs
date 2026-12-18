import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const jobTool = 'blender_job'
const script = [
  'import bpy, json',
  'print("HEADLESS " + json.dumps({"dsh_smoke_blender": bpy.app.version_string}))',
].join('\n')

test('generic MCP submits and collects a real fresh Blender job', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-mcp-headless-'))
  const config = join(work, 'dsh-blender.config.json')
  const blender = process.env.DSH_BLENDER_EXE
  const isolatedEnv = {
    HOME: work,
    USERPROFILE: work,
    DSH_BLENDER_CONFIG: config,
    DSH_BLENDER_WORKDIR: work,
    DSH_BLENDER_WORKSPACE: work,
    ...(blender ? { DSH_BLENDER_EXE: blender } : {}),
  }
  const isolatedKeys = new Set([
    ...Object.keys(isolatedEnv),
    ...Object.keys(process.env).filter((name) => name.toUpperCase().startsWith('DSH_BLENDER_')),
  ])
  const originalEnv = new Map([...isolatedKeys].map((name) => [name, process.env[name]]))
  for (const name of isolatedKeys) delete process.env[name]
  Object.assign(process.env, isolatedEnv)

  let app
  const client = new Client({ name: 'headless-smoke', version: '1' })
  try {
    writeFileSync(config, '{}\n')
    const { createGatewayApp } = await import('../lib/runtime/gateway/app.js')
    app = createGatewayApp({ port: 0, trace: null })
    const listened = once(app.server, 'listening')
    app.server.listen(0, '127.0.0.1')
    await listened
    const { port } = app.server.address()
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./mcp-server.mjs', import.meta.url)), '--profile=generic'],
      env: {
        ...isolatedEnv,
        DSH_BLENDER_GATEWAY_PORT: String(port),
        // The test owns the real Gateway; the stdio child must not start another one.
        DSH_BLENDER_TEST_NO_SPAWN: '1',
      },
    })
    await client.connect(transport, { timeout: 10000 })
    const { tools } = await client.listTools()
    assert.equal(client.getServerCapabilities().resources, undefined)
    assert.ok(tools.find(({ name }) => name === jobTool)?.inputSchema.properties.id)

    const call = async (args) => {
      const reply = await client.callTool({ name: jobTool, arguments: args }, undefined, {
        timeout: 45000,
      })
      const [envelope, message] = reply.content
      assert.equal(reply.isError, false, message?.text ?? envelope?.text)
      return { receipt: JSON.parse(envelope.text), message: message?.text }
    }
    const submitted = await call({
      action: 'submit',
      kind: 'headless',
      script,
      timeout_ms: 30000,
      headless: { factory_startup: true, device: 'CPU' },
    })
    const id = submitted.receipt.job_id
    assert.ok(id, 'submit must return a job id')
    assert.equal(submitted.receipt.jobId, id)
    for (const step of ['wait', 'collect']) {
      assert.ok(
        submitted.receipt.next.some(
          ({ op, args }) => op === jobTool && args.action === step && args.id === id,
        ),
        'submit receipt must provide a usable ' + step + ' step',
      )
    }

    const waited = await call({ action: 'wait', id, timeout_ms: 35000 })
    const collected = await call({ action: 'collect', id })
    assert.equal(waited.receipt.job_id, id)
    assert.equal(collected.receipt.job_id, id)
    assert.equal(waited.receipt.state, 'completed', collected.message)
    assert.equal(collected.receipt.state, 'completed')
    const version = collected.message?.match(/"dsh_smoke_blender"\s*:\s*"([^"]+)"/)?.[1]
    assert.match(version ?? '', /^\d+\.\d+\.\d+/, collected.message)
    t.diagnostic('Blender ' + version)
  } finally {
    try {
      await client.close()
    } finally {
      app?.close()
      for (const [name, previous] of originalEnv) {
        if (previous === undefined) delete process.env[name]
        else process.env[name] = previous
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})
