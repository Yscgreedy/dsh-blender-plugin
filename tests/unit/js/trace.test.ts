import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRouter } from '../../../runtime/http/router.js'
import { json, readBody } from '../../../runtime/http/response.js'
import {
  buildTraceRecord,
  countCodeStats,
  createTraceRecorder,
  extractRequestMeta,
  mapRouteToTool,
  parseTraceMode,
  redactText,
  sanitizeSessionId,
  shouldTraceCall,
} from '../../../runtime/http/trace.js'
import {
  formatTraceSummary,
  parseJsonlText,
  summarizeTraceRecords,
} from '../../../scripts/trace-summary.mjs'

const TMP_DIRS: string[] = []
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-test-'))
  TMP_DIRS.push(dir)
  return dir
}

afterEach(() => {
  while (TMP_DIRS.length) {
    const dir = TMP_DIRS.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort cleanup */
    }
  }
})

async function sendJson(
  server: http.Server,
  routePath: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('server not listening')
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: routePath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode || 0,
            data: JSON.parse(text) as Record<string, unknown>,
          })
        })
      },
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

describe('parseTraceMode & sanitization helpers', () => {
  it('parses off, 1, and verbose modes accurately', () => {
    expect(parseTraceMode(undefined)).toBe('off')
    expect(parseTraceMode('')).toBe('off')
    expect(parseTraceMode('0')).toBe('off')
    expect(parseTraceMode('off')).toBe('off')
    expect(parseTraceMode('false')).toBe('off')
    expect(parseTraceMode('1')).toBe('1')
    expect(parseTraceMode('true')).toBe('1')
    expect(parseTraceMode('verbose')).toBe('verbose')
    expect(parseTraceMode('VERBOSE')).toBe('verbose')
    expect(parseTraceMode('unknown')).toBe('off')
  })

  it('strips secrets, tokens, and base64 image payloads', () => {
    const raw =
      'token=supersecret123 Bearer abcdef.123456 data:image/png;base64,iVBORw0KGgoAAAANSUhEUg== ghp_1234567890abcdefghij'
    const redacted = redactText(raw, 200)
    expect(redacted).not.toContain('supersecret123')
    expect(redacted).not.toContain('abcdef.123456')
    expect(redacted).not.toContain('iVBORw0KGgo')
    expect(redacted).not.toContain('ghp_1234567890')
    expect(redacted).toContain('[REDACTED]')
  })

  it('records only agent-attributed calls: no UI polling, no host-control, no anonymous', () => {
    const modelCaller = {
      hostId: 'host-1',
      dshSessionId: 'sess-alpha',
      agentId: 'agent-main',
      role: 'main' as const,
    }
    expect(shouldTraceCall('/host/selection/latest', modelCaller)).toBe(false)
    expect(shouldTraceCall('/host/selection', modelCaller)).toBe(true)
    expect(shouldTraceCall('/act', modelCaller)).toBe(true)
    expect(shouldTraceCall('/plan', modelCaller)).toBe(true)
    expect(shouldTraceCall('/act', null)).toBe(false)
    expect(
      shouldTraceCall('/act', {
        ...modelCaller,
        dshSessionId: 'host-control',
        agentId: 'host-control',
      }),
    ).toBe(false)
  })

  it('sanitizes session IDs against path traversal and counts non-empty code lines', () => {
    expect(sanitizeSessionId('../evil/sess:01')).toBe('_evil_sess_01')
    expect(sanitizeSessionId('')).toBe('anonymous')
    expect(countCodeStats('import bpy\n\n  # comment\nx = 1\n  \n')).toEqual({
      chars: 33,
      lines: 3,
    })
  })
})

describe('createTraceRecorder & Gateway router integration', () => {
  it('performs zero disk writes and creates no trace directory when mode is off', async () => {
    const workDir = makeTmpDir()
    const recorder = createTraceRecorder({ mode: 'off', workDir })
    expect(recorder).toBeNull()

    const router = createRouter({
      HOST: '127.0.0.1',
      PORT: 0,
      bump: () => {},
      trace: recorder,
      routes: [
        {
          method: 'POST',
          paths: ['/act'],
          fn: async (req, res) => {
            await readBody(req)
            json(res, 200, { ok: true })
          },
        },
      ],
    })
    const server = http.createServer(router)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const resp = await sendJson(server, '/act', { code: 'import bpy\nx = 1' })
      expect(resp.status).toBe(200)
      expect(fs.existsSync(path.join(workDir, 'trace'))).toBe(false)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('writes sanitized JSONL metadata with length/byte metrics and no raw source code in mode 1', async () => {
    const workDir = makeTmpDir()
    const recorder = createTraceRecorder({
      mode: '1',
      workDir,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    })
    expect(recorder).not.toBeNull()

    const router = createRouter({
      HOST: '127.0.0.1',
      PORT: 0,
      bump: () => {},
      trace: recorder,
      routes: [
        {
          method: 'POST',
          paths: ['/act'],
          fn: async (req, res) => {
            await readBody(req)
            json(res, 200, {
              ok: true,
              verdict: 'pass',
              warnings: ['non-manifold edge count = 2'],
            })
          },
        },
        {
          method: 'POST',
          paths: ['/plan'],
          fn: async (req, res) => {
            await readBody(req)
            json(res, 200, {
              ok: false,
              code: 'unknown_op',
              did_you_mean: ['geo_box'],
            })
          },
        },
      ],
    })
    const server = http.createServer(router)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const secretCode =
        'import bpy\napi_key="MY_TOP_SECRET_VALUE"\nbpy.ops.mesh.primitive_cube_add()\n'
      const callerHeaders = {
        'x-dsh-host-id': 'host-1',
        'x-dsh-session-id': 'sess-alpha',
        'x-dsh-agent-id': 'agent-main',
        'x-dsh-agent-role': 'main',
      }
      await sendJson(server, '/act', { code: secretCode }, callerHeaders)
      await sendJson(server, '/plan', { op: 'geo_bx', args: {} }, callerHeaders)
      await recorder!.flush()

      const files = fs.readdirSync(path.join(workDir, 'trace'))
      expect(files.length).toBe(1)
      expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}_sess-alpha\.jsonl$/)
      const rawText = fs.readFileSync(path.join(workDir, 'trace', files[0]), 'utf8')
      expect(rawText).not.toContain('MY_TOP_SECRET_VALUE')
      expect(rawText).not.toContain('primitive_cube_add')

      const { records, malformed } = parseJsonlText(rawText)
      expect(malformed).toBe(0)
      expect(records.length).toBe(2)

      const actRec = records[0] as Record<string, unknown>
      expect(actRec.tool).toBe('blender_py')
      expect(actRec.session).toBe('sess-alpha')
      expect(actRec.caller).toBe('agent-main(main)')
      expect(actRec.lang).toBe('py')
      expect(actRec.code_chars).toBe(secretCode.length)
      expect(actRec.code_lines).toBe(3)
      expect(Number(actRec.req_bytes)).toBeGreaterThan(secretCode.length)
      expect(Number(actRec.resp_bytes)).toBeGreaterThan(10)
      expect(actRec.ok).toBe(true)
      expect(actRec.verdict).toBe('pass')
      expect(actRec.code_preview).toBeUndefined()

      const planRec = records[1] as Record<string, unknown>
      expect(planRec.tool).toBe('blender_op')
      expect(planRec.op).toBe('geo_bx')
      expect(planRec.ok).toBe(false)
      expect(planRec.error_code).toBe('unknown_op')
      expect(planRec.alias_or_typo_hits).toEqual(['geo_box'])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('includes a redacted code_preview in verbose mode and fails open on disk write errors', async () => {
    const workDir = makeTmpDir()
    const failingRecorder = createTraceRecorder({
      mode: 'verbose',
      workDir,
      appendFile: async () => {
        throw new Error('ENOSPC: disk full')
      },
    })
    expect(failingRecorder).not.toBeNull()

    const router = createRouter({
      HOST: '127.0.0.1',
      PORT: 0,
      bump: () => {},
      trace: failingRecorder,
      routes: [
        {
          method: 'POST',
          paths: ['/act'],
          fn: async (req, res) => {
            await readBody(req)
            json(res, 200, { ok: true })
          },
        },
      ],
    })
    const server = http.createServer(router)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const resp = await sendJson(
        server,
        '/act',
        { code: 'import bpy\ntoken="secret_xyz"\nprint(1)' },
        {
          'x-dsh-host-id': 'host-1',
          'x-dsh-session-id': 'sess-alpha',
          'x-dsh-agent-id': 'agent-main',
          'x-dsh-agent-role': 'main',
        },
      )
      expect(resp.status).toBe(200)
      expect(resp.data.ok).toBe(true)
      await expect(failingRecorder!.flush()).resolves.toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    const built = buildTraceRecord(
      {
        t0: Date.now() - 12,
        route: '/act',
        method: 'POST',
        caller: null,
        instanceTarget: null,
        verbose: true,
        reqBytes: 40,
        respBytes: 20,
        reqMeta: {
          target: 'gui',
          op: null,
          irOps: null,
          lang: 'py',
          codeChars: 35,
          codeLines: 2,
          codePreview: redactText('import bpy\ntoken="secret_xyz"'),
        },
        respMeta: { ok: true, verdict: null, errorCode: null, aliasOrTypoHits: [], warns: [] },
      },
      'verbose',
    )
    expect(built.code_preview).toContain('import bpy')
    expect(built.code_preview).not.toContain('secret_xyz')
    expect(built.code_preview).toContain('[REDACTED]')
  })

  it('does not write /host/selection/latest polling but does record modeling calls', async () => {
    const workDir = makeTmpDir()
    const recorder = createTraceRecorder({
      mode: '1',
      workDir,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    })
    expect(recorder).not.toBeNull()

    const router = createRouter({
      HOST: '127.0.0.1',
      PORT: 0,
      bump: () => {},
      trace: recorder,
      routes: [
        {
          method: 'POST',
          paths: ['/host/selection/latest'],
          fn: async (req, res) => {
            await readBody(req)
            json(res, 200, { ok: true, selection: [] })
          },
        },
        {
          method: 'POST',
          paths: ['/act'],
          fn: async (req, res) => {
            await readBody(req)
            json(res, 200, { ok: true })
          },
        },
      ],
    })
    const server = http.createServer(router)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const callerHeaders = {
        'x-dsh-host-id': 'host-1',
        'x-dsh-session-id': 'sess-alpha',
        'x-dsh-agent-id': 'agent-main',
        'x-dsh-agent-role': 'main',
      }
      await sendJson(server, '/host/selection/latest', {})
      await sendJson(server, '/act', { code: 'print(1)' }, callerHeaders)
      await recorder!.flush()
      const traceDir = path.join(workDir, 'trace')
      const records = fs
        .readdirSync(traceDir)
        .flatMap(
          (name) => parseJsonlText(fs.readFileSync(path.join(traceDir, name), 'utf8')).records,
        )
      expect(records.map((rec) => (rec as Record<string, unknown>).route)).toEqual(['/act'])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('does not record anonymous UI requests or host-control lifecycle calls', async () => {
    const workDir = makeTmpDir()
    const recorder = createTraceRecorder({
      mode: '1',
      workDir,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    })
    const router = createRouter({
      HOST: '127.0.0.1',
      PORT: 0,
      bump: () => {},
      trace: recorder,
      routes: [
        {
          method: 'POST',
          paths: ['/act'],
          fn: async (req, res) => {
            await readBody(req)
            json(res, 200, { ok: true })
          },
        },
      ],
    })
    const server = http.createServer(router)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const hostControl = {
        'x-dsh-host-id': 'host-pid-1',
        'x-dsh-session-id': 'host-control',
        'x-dsh-agent-id': 'host-control',
        'x-dsh-agent-role': 'main',
      }
      const modelCaller = {
        'x-dsh-host-id': 'host-1',
        'x-dsh-session-id': 'sess-alpha',
        'x-dsh-agent-id': 'agent-main',
        'x-dsh-agent-role': 'main',
      }
      await sendJson(server, '/act', { code: 'ui-poll' })
      await sendJson(server, '/act', { code: 'host-control' }, hostControl)
      await sendJson(server, '/act', { code: 'model-call' }, modelCaller)
      await recorder!.flush()
      const traceDir = path.join(workDir, 'trace')
      const records = fs
        .readdirSync(traceDir)
        .flatMap(
          (name) => parseJsonlText(fs.readFileSync(path.join(traceDir, name), 'utf8')).records,
        ) as Array<Record<string, unknown>>
      expect(records).toHaveLength(1)
      expect(records[0].session).toBe('sess-alpha')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('caps each JSONL at maxFileBytes and keeps only the current + previous segment', async () => {
    const workDir = makeTmpDir()
    const base = {
      ts: '2026-12-03T10:00:00.000Z',
      session: 'sess-cap',
      caller: 'anonymous',
      tool: 'blender_op',
      route: '/plan',
      target: null,
      op: null,
      ir_ops: null,
      lang: null,
      ok: true,
      verdict: null,
      error_code: null,
      alias_or_typo_hits: [],
      warns: [],
      code_chars: null,
      code_lines: null,
      req_bytes: 0,
      resp_bytes: 0,
    }
    const lineBytes = Buffer.byteLength(JSON.stringify({ ...base, ms: 0 }) + '\n')
    const maxFileBytes = lineBytes * 2 + 16
    const recorder = createTraceRecorder({ mode: '1', workDir, maxFileBytes })
    expect(recorder).not.toBeNull()
    for (let i = 0; i < 5; i += 1) await recorder!.record({ ...base, ms: i })
    await recorder!.flush()

    const traceDir = path.join(workDir, 'trace')
    const files = fs.readdirSync(traceDir).sort()
    expect(files).toHaveLength(2)
    expect(files.filter((name) => name.endsWith('.1.jsonl'))).toHaveLength(1)
    for (const name of files) {
      expect(fs.statSync(path.join(traceDir, name)).size).toBeLessThanOrEqual(maxFileBytes)
    }
    const records = files.flatMap(
      (name) =>
        parseJsonlText(fs.readFileSync(path.join(traceDir, name), 'utf8')).records as Array<
          Record<string, unknown>
        >,
    )
    expect(records.map((rec) => Number(rec.ms)).sort((a, b) => a - b)).toEqual([2, 3, 4])
  })

  it('rotates an existing oversized file before appending, preserving the old segment', async () => {
    const workDir = makeTmpDir()
    const traceDir = path.join(workDir, 'trace')
    fs.mkdirSync(traceDir, { recursive: true })
    const file = path.join(traceDir, '2026-12-03_sess-old.jsonl')
    const padding = 'x'.repeat(400)
    fs.writeFileSync(file, padding + '\n')
    const recorder = createTraceRecorder({ mode: '1', workDir, maxFileBytes: 200 })
    await recorder!.record({
      ts: '2026-12-03T10:00:00.000Z',
      session: 'sess-old',
      caller: 'anonymous',
      tool: 'blender_op',
      route: '/plan',
      target: null,
      op: null,
      ir_ops: null,
      lang: null,
      ms: 1,
      ok: true,
      verdict: null,
      error_code: null,
      alias_or_typo_hits: [],
      warns: [],
      code_chars: null,
      code_lines: null,
      req_bytes: 0,
      resp_bytes: 0,
    })
    await recorder!.flush()
    expect(fs.readFileSync(file.replace(/\.jsonl$/, '.1.jsonl'), 'utf8')).toBe(padding + '\n')
    const current = parseJsonlText(fs.readFileSync(file, 'utf8')).records
    expect(current).toHaveLength(1)
  })
})

describe('scripts/trace-summary.mjs aggregation', () => {
  it('computes distributions, percentiles, escape-hatch ratios, safety events, and long bpy hotspots', () => {
    const records = [
      {
        ts: '2026-12-03T10:00:00Z',
        session: 's1',
        tool: 'blender_op',
        op: 'geo_box',
        ms: 10,
        ok: true,
        verdict: 'pass',
        error_code: null,
        alias_or_typo_hits: [],
        req_bytes: 100,
        resp_bytes: 300,
      },
      {
        ts: '2026-12-03T10:00:01Z',
        session: 's1',
        tool: 'blender_op',
        op: 'geo_bx',
        ms: 20,
        ok: false,
        verdict: 'fail',
        error_code: 'unknown_op',
        alias_or_typo_hits: ['geo_box'],
        req_bytes: 120,
        resp_bytes: 250,
      },
      {
        ts: '2026-12-03T10:00:02Z',
        session: 's1',
        tool: 'blender_py',
        target: 'gui',
        lang: 'py',
        ms: 150,
        ok: false,
        verdict: 'fail',
        error_code: 'human_modified',
        code_chars: 3200,
        code_lines: 85,
        req_bytes: 3300,
        resp_bytes: 400,
      },
      {
        ts: '2026-12-03T10:00:03Z',
        session: 's2',
        tool: 'blender_eval',
        lang: 'js',
        ir_ops: ['box', 'bevel', 'cut'],
        ms: 45,
        ok: true,
        verdict: 'degraded',
        error_code: 'scope_violation',
        code_chars: 420,
        code_lines: 12,
        req_bytes: 500,
        resp_bytes: 600,
      },
      {
        ts: '2026-12-03T10:00:04Z',
        session: 's2',
        tool: 'blender_eval',
        lang: 'recipe',
        ir_ops: ['box', 'cut'],
        ms: 30,
        ok: true,
        verdict: 'pass',
        code_chars: 300,
        code_lines: 10,
        req_bytes: 380,
        resp_bytes: 500,
      },
    ]

    const summary = summarizeTraceRecords(records, { top: 5, longLines: 60, longChars: 2500 })
    expect(summary.totalCalls).toBe(5)
    expect(summary.sessions).toBe(2)
    expect(summary.ok).toBe(3)
    expect(summary.fail).toBe(2)
    expect(summary.degraded).toBe(1)
    expect(summary.latencyMs.p50).toBe(30)
    expect(summary.latencyMs.p95).toBe(150)
    expect(summary.escapeHatch.py).toBe(1)
    expect(summary.escapeHatch.js).toBe(1)
    expect(summary.escapeHatch.recipe).toBe(1)
    expect(summary.safetyEvents).toEqual({ humanConflicts: 1, scopeViolations: 1 })
    expect(summary.topIrOps[0]).toEqual({ key: 'box', count: 2 })
    expect(summary.topAliasOrTypoHits[0]).toEqual({ key: 'geo_box', count: 1 })
    expect(summary.codeLength.bpy.chars.p50).toBe(3200)
    expect(summary.codeLength.bpy.lines.p90).toBe(85)
    expect(summary.longBpyHotspots.length).toBe(1)
    expect(summary.longBpyHotspots[0].code_lines).toBe(85)

    const report = formatTraceSummary(summary)
    expect(report).toContain('DSH Blender Trace Summary')
    expect(report).toContain('Long bpy hotspots')
    expect(report).toContain('85 lines / 3200 chars')
    // #88: wait/exec 的 p95 也打出来（p50=0 不代表没等待）。
    expect(report).toContain('(wait p50=- / p95=-, exec p50=- / p95=-)')
  })

  it('attributes /worker route by op and excludes non-py ops from escapeHatch.py', () => {
    expect(mapRouteToTool('/worker', 'see')).toBe('blender_see')
    expect(mapRouteToTool('/worker', 'watch')).toBe('blender_see')
    expect(mapRouteToTool('/worker', 'checkpoint')).toBe('blender_tx')
    expect(mapRouteToTool('/worker', 'revert')).toBe('blender_tx')
    expect(mapRouteToTool('/worker', 'checkpoints')).toBe('blender_tx')
    expect(mapRouteToTool('/worker', 'start')).toBe('blender_session')
    expect(mapRouteToTool('/worker', 'stop')).toBe('blender_session')
    expect(mapRouteToTool('/worker', 'restart')).toBe('blender_session')
    expect(mapRouteToTool('/worker', 'status')).toBe('blender_session')
    expect(mapRouteToTool('/worker', 'list')).toBe('blender_session')
    expect(mapRouteToTool('/worker', 'reset')).toBe('blender_session')
    expect(mapRouteToTool('/worker', 'relocate')).toBe('blender_session')
    expect(mapRouteToTool('/worker', 'exec')).toBe('blender_py')
    expect(mapRouteToTool('/worker', 'digest')).toBe('blender_py')
    expect(mapRouteToTool('/worker', null)).toBe('blender_py')
    expect(mapRouteToTool('/worker')).toBe('blender_py')

    const mkWorkerRec = (op: string) =>
      buildTraceRecord(
        {
          t0: Date.now() - 5,
          route: '/worker',
          method: 'POST',
          caller: null,
          instanceTarget: null,
          verbose: false,
          reqBytes: 20,
          respBytes: 20,
          reqMeta: {
            target: 'worker:default',
            op,
            irOps: null,
            lang: op === 'exec' ? 'py' : null,
            codeChars: op === 'exec' ? 12 : null,
            codeLines: op === 'exec' ? 1 : null,
            codePreview: null,
          },
          respMeta: { ok: true, verdict: null, errorCode: null, aliasOrTypoHits: [], warns: [] },
        },
        '1',
      )

    expect(mkWorkerRec('see').tool).toBe('blender_see')
    expect(mkWorkerRec('checkpoint').tool).toBe('blender_tx')
    expect(mkWorkerRec('start').tool).toBe('blender_session')
    expect(mkWorkerRec('exec').tool).toBe('blender_py')

    const summary = summarizeTraceRecords(
      [
        mkWorkerRec('see'),
        mkWorkerRec('checkpoint'),
        mkWorkerRec('start'),
        mkWorkerRec('digest'),
        mkWorkerRec('exec'),
      ],
      { top: 10, longLines: 60, longChars: 2500 },
    )
    expect(summary.escapeHatch.py).toBe(1)
  })

  it('extracts codeLines and codeChars from script_file for /job headless submissions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-script-'))
    try {
      const pyFile = path.join(dir, 'build_chair.py')
      const src = 'import bpy\n\ndef main():\n    return 1\n'
      fs.writeFileSync(pyFile, src, 'utf8')

      const meta = extractRequestMeta(
        '/job',
        JSON.stringify({
          op: 'submit',
          kind: 'headless',
          params: { script_file: pyFile },
        }),
        null,
        false,
      )
      expect(meta.lang).toBe('py')
      expect(meta.codeLines).toBe(3)
      expect(meta.codeChars).toBe(src.length)

      const missingMeta = extractRequestMeta(
        '/job',
        JSON.stringify({
          op: 'submit',
          kind: 'headless',
          params: { script_file: path.join(dir, 'missing.py') },
        }),
        null,
        false,
      )
      expect(missingMeta.lang).toBeNull()
      expect(missingMeta.codeLines).toBeNull()
      expect(missingMeta.codeChars).toBeNull()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
