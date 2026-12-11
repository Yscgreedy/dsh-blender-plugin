import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  addTraceWaitMs,
  recordTraceBinaryResponse,
  recordTraceRequestBody,
  recordTraceResponse,
  runWithTrace,
} from '../../../runtime/http/trace.js'
import type { TraceCapture } from '../../../runtime/http/trace.js'
import {
  buildAddonEvent,
  buildJobTransitionEvent,
  buildV2TraceRecord,
  isNoisyJobPoll,
  shouldKeepRecord,
} from '../../../runtime/http/trace-v2.js'
import { createTraceDirectoryWriter } from '../../../runtime/http/trace-writer.js'
import { JobQueue } from '../../../runtime/core/queue/manager.js'
import { waitForPyLock } from '../../../runtime/core/sessions/py-lock.js'
import { fail } from '../../../runtime/core/sessions/types.js'
import { waitForAddonInstance } from '../../../runtime/core/sessions/virtual-gui.js'
import {
  collectTraceFiles,
  parseJsonlText,
  summarizeTraceRecords,
} from '../../../scripts/trace-summary.mjs'

const TMP: string[] = []
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-v2-'))
  TMP.push(dir)
  return dir
}

afterEach(() => {
  while (TMP.length) {
    const dir = TMP.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
})

function makeCapture(overrides: Partial<TraceCapture> = {}): TraceCapture {
  return {
    t0: Date.now() - 25,
    route: '/act',
    method: 'POST',
    caller: {
      hostId: 'h1',
      dshSessionId: 'sess-alpha',
      agentId: 'agent-main',
      parentAgentId: 'parent-0',
      role: 'main',
      turnId: 'turn-1',
      callId: 'call-1',
    },
    instanceTarget: 'inst-1',
    verbose: true,
    reqBytes: 0,
    respBytes: 0,
    reqMeta: null,
    respMeta: null,
    dispatch: {
      rootSessionId: 'sess-alpha',
      workspace: 'D:/works/proj',
      orphan: false,
      fileName: 'main.jsonl',
      agents: ['agent-main(main)'],
      policy: {
        level: 'diagnostic',
        errorsOnly: false,
        dir: '/tmp/trace',
        sessionDir: '/tmp/trace/sess-alpha',
        source: 'session',
        dirSource: 'global',
      },
    },
    ...overrides,
  }
}

describe('Schema v2 levels, timings, redaction, and errorsOnly', () => {
  it('captures metrics, wait_ms/exec_ms, diagnostic summaries, and full payloads', () => {
    const cap = makeCapture()
    runWithTrace(cap, () => {
      recordTraceRequestBody(
        JSON.stringify({
          op: 'exec',
          token: 'secret_abc',
          code: 'import bpy\nprint("hi")',
          extra: { count: 3 },
        }),
      )
      addTraceWaitMs(5)
      recordTraceResponse({
        ok: false,
        verdict: 'fail',
        error_code: 'human_modified',
        root_cause: 'Cube modified by human',
        fix: 're-read',
        warns: ['w1'],
      })
    })

    const m = buildV2TraceRecord(cap, 'metrics').record
    expect(m.schema).toBe(2)
    expect(m.kind).toBe('call')
    expect(m.wait_ms).toBe(5)
    // #88: exec_ms 是 ms 去掉等待后的执行段，两者相加恒等于 ms。
    expect(m.exec_ms).toBe(Number(m.ms) - 5)
    expect(m.params_summary).toBeUndefined()
    expect(m.code_preview).toBeUndefined()

    const d = buildV2TraceRecord(cap, 'diagnostic').record
    expect(d.code_sha256).toMatch(/^[0-9a-f]{16}$/)
    expect(String(d.code_preview)).toContain('import bpy')
    expect((d.params_summary as Record<string, unknown>).token).toBe('[REDACTED]')
    expect((d.params_summary as Record<string, unknown>).code).toBeUndefined()
    expect((d.error_detail as Record<string, unknown>).root_cause).toBe('Cube modified by human')
    expect((d.result_summary as Record<string, unknown>).verdict).toBe('fail')

    const f = buildV2TraceRecord(cap, 'full')
    expect(f.blobs.length).toBe(0)
    expect(String(f.record.req_payload)).toContain('[REDACTED]')
    expect(String(f.record.req_payload)).not.toContain('secret_abc')
    expect(JSON.parse(String(f.record.req_payload)).token).toBe('[REDACTED]')
    expect(String(f.record.resp_payload)).toContain('human_modified')
  })

  it('filters records accurately when errorsOnly is enabled', () => {
    expect(shouldKeepRecord({ ok: true, verdict: 'pass', warns: [] }, true)).toBe(false)
    expect(shouldKeepRecord({ ok: false }, true)).toBe(true)
    expect(shouldKeepRecord({ ok: true, verdict: 'degraded' }, true)).toBe(true)
    expect(shouldKeepRecord({ ok: true, error_code: 'x' }, true)).toBe(true)
    expect(shouldKeepRecord({ ok: true, warns: ['warn'] }, true)).toBe(true)
    expect(shouldKeepRecord({ ok: true }, false)).toBe(true)
  })

  it('externalizes >4 KiB payloads in full level to blobs/ with sha256 references', async () => {
    const dir = makeTmp()
    const sessionDir = path.join(dir, 'sess-blob')
    const writer = createTraceDirectoryWriter()
    const cap = makeCapture()
    const bigCode = 'x = 1\n'.repeat(1000)
    runWithTrace(cap, () => {
      recordTraceRequestBody(JSON.stringify({ code: bigCode }))
      recordTraceResponse({ ok: true })
    })
    const built = buildV2TraceRecord(cap, 'full')
    expect(built.blobs.length).toBe(1)
    expect(built.blobs[0].field).toBe('req_payload')

    await writer.writeRecord(
      {
        sessionDir,
        fileName: 'main.jsonl',
        blobs: built.blobs,
      },
      built.record,
    )
    await writer.flush()

    const lines = parseJsonlText(
      fs.readFileSync(path.join(sessionDir, 'main.jsonl'), 'utf8'),
    ).records
    expect(lines.length).toBe(1)
    const ref = lines[0].req_payload as Record<string, unknown>
    expect(String(ref.blob)).toMatch(/^blobs\/\d{6}_req_payload\.json$/)
    expect(Number(ref.bytes)).toBeGreaterThan(4096)
    expect(String(ref.sha256)).toMatch(/^[0-9a-f]{16}$/)
    expect(fs.existsSync(path.join(sessionDir, String(ref.blob)))).toBe(true)
  })

  it('resumes blob numbering across writer restarts and recovers after dir deletion', async () => {
    const dir = makeTmp()
    const sessionDir = path.join(dir, 'sess-restart')
    const w1 = createTraceDirectoryWriter()
    await w1.writeRecord(
      {
        sessionDir,
        fileName: 'main.jsonl',
        blobs: [{ field: 'req_payload', content: '{"n":1}', ext: 'json' }],
      },
      { n: 1 },
    )
    await w1.flush()

    const w2 = createTraceDirectoryWriter()
    await w2.writeRecord(
      {
        sessionDir,
        fileName: 'main.jsonl',
        blobs: [{ field: 'req_payload', content: '{"n":2}', ext: 'json' }],
      },
      { n: 2 },
    )
    await w2.flush()
    const blobs = fs.readdirSync(path.join(sessionDir, 'blobs')).sort()
    expect(blobs).toEqual(['000001_req_payload.json', '000002_req_payload.json'])
    expect(fs.readFileSync(path.join(sessionDir, 'blobs', blobs[0]), 'utf8')).toBe('{"n":1}')

    fs.rmSync(sessionDir, { recursive: true, force: true })
    await w2.writeRecord({ sessionDir, fileName: 'main.jsonl' }, { n: 3 })
    await w2.flush()
    const recovered = parseJsonlText(
      fs.readFileSync(path.join(sessionDir, 'main.jsonl'), 'utf8'),
    ).records
    expect(recovered.length).toBe(1)
    expect(recovered[0].n).toBe(3)
  })

  it('records wait_ms into active TraceCapture when waitForPyLock retries py_busy', async () => {
    const cap = makeCapture()
    let tries = 0
    await runWithTrace(cap, async () => {
      const res = await waitForPyLock(() => {
        tries += 1
        if (tries === 1) {
          return fail('py_busy', 'session', 'busy', 'wait')
        }
        return { ok: true, sessionId: 's1' }
      }, 300)
      expect(res.ok).toBe(true)
    })
    expect(cap.waitMs).toBeGreaterThan(0)
  })

  it('derives exec_ms from the measured latency so a slow call never reports 0/0', () => {
    const cap = makeCapture({ t0: Date.now() - 120 })
    runWithTrace(cap, () => {
      recordTraceRequestBody(JSON.stringify({ code: 'x = 1' }))
      recordTraceResponse({ ok: true })
    })
    const rec = buildV2TraceRecord(cap, 'diagnostic').record as {
      ms: number
      wait_ms: number
      exec_ms: number
    }
    expect(rec.ms).toBeGreaterThanOrEqual(120)
    expect(rec.wait_ms).toBe(0)
    expect(rec.exec_ms).toBe(rec.ms)
    expect(rec.wait_ms + rec.exec_ms).toBe(rec.ms)
  })

  it('records the addon handshake wait into wait_ms instead of losing it', async () => {
    const cap = makeCapture({ route: '/lease', method: 'POST', t0: Date.now() })
    const ready = await runWithTrace(cap, () => waitForAddonInstance(() => [], 'vgui-none', 120))
    expect(ready).toBe(false)
    expect(cap.waitMs).toBeGreaterThanOrEqual(100)
    const rec = buildV2TraceRecord(cap, 'diagnostic').record as {
      ms: number
      wait_ms: number
      exec_ms: number
    }
    expect(rec.wait_ms).toBeGreaterThanOrEqual(100)
    expect(rec.exec_ms).toBeLessThan(rec.ms)
    expect(rec.wait_ms + rec.exec_ms).toBe(rec.ms)
  })

  it('clamps a recorded wait to the call duration so the split never goes negative', () => {
    const cap = makeCapture({ t0: Date.now() - 10, waitMs: 900 })
    const rec = buildV2TraceRecord(cap, 'metrics').record as {
      ms: number
      wait_ms: number
      exec_ms: number
    }
    expect(rec.wait_ms).toBe(rec.ms)
    expect(rec.exec_ms).toBe(0)
  })
})

describe('binary routes, noisy poll suppression, JobQueue transitions, and addon events', () => {
  it('records binary image metadata and suppresses noisy successful GET /job polls', () => {
    const viewCap = makeCapture({ route: '/view', method: 'POST', verbose: false })
    runWithTrace(viewCap, () => {
      recordTraceBinaryResponse({ bytes: 12345, width: 800, height: 600, viewpoint: 'camera' })
    })
    const viewRec = buildV2TraceRecord(viewCap, 'metrics').record
    expect(viewRec.resp_bytes).toBe(12345)
    expect(viewRec.image).toEqual({ bytes: 12345, width: 800, height: 600, viewpoint: 'camera' })

    const okPollCap = makeCapture({ route: '/job', method: 'GET', verbose: false })
    expect(isNoisyJobPoll(okPollCap, { ok: true, warns: [] })).toBe(true)
    expect(isNoisyJobPoll(okPollCap, { ok: false, error_code: 'job_not_found' })).toBe(false)
  })

  it('emits JobQueue transitions and addon events into events.jsonl', async () => {
    const dir = makeTmp()
    const sessionDir = path.join(dir, 'sess-ev')
    const writer = createTraceDirectoryWriter()

    const queue = new JobQueue({
      executor: {
        start: () => ({
          pid: 1234,
          cancel: () => {},
          done: Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
        }),
      },
      onTransition: ({ job, from, to, reason, at }) => {
        const entry = buildJobTransitionEvent({
          rootSessionId: job.owner?.dshSessionId || 'unknown',
          workspace: null,
          jobId: job.id,
          kind: job.kind,
          from,
          to,
          reason,
          at,
        })
        void writer.writeRecord({ sessionDir, fileName: 'events.jsonl' }, entry)
      },
    })

    const jobCaller = {
      hostId: 'h1',
      dshSessionId: 'sess-ev',
      agentId: 'a1',
      role: 'main' as const,
    }
    const sub = queue.submit(jobCaller, { kind: 'headless', script: 'print(1)' })
    expect(sub.id).toBeTruthy()
    await queue.wait(jobCaller, sub.id, 3000)
    const addonEv = buildAddonEvent({
      rootSessionId: 'sess-ev',
      workspace: null,
      instanceId: 'inst-1',
      eventName: 'human_edit',
      detail: { count: 2 },
    })
    await writer.writeRecord({ sessionDir, fileName: 'events.jsonl' }, addonEv)
    await writer.flush()

    const events = parseJsonlText(
      fs.readFileSync(path.join(sessionDir, 'events.jsonl'), 'utf8'),
    ).records
    const transitions = events.filter((e: Record<string, unknown>) => e.kind === 'job_transition')
    expect(transitions.length).toBeGreaterThanOrEqual(2)
    expect(transitions.some((e: Record<string, unknown>) => e.to === 'completed')).toBe(true)
    expect(
      events.some((e: Record<string, unknown>) => e.kind === 'event' && e.event === 'human_edit'),
    ).toBe(true)
  })

  it('recursively collects session directory jsonl files, skips blobs/, and summarizes v2 metrics', async () => {
    const root = makeTmp()
    const sessDir = path.join(root, 'ws_a', 'sess-1')
    const blobsDir = path.join(sessDir, 'blobs')
    fs.mkdirSync(blobsDir, { recursive: true })
    fs.writeFileSync(path.join(blobsDir, '000001_req_payload.json'), '{"ignore":true}', 'utf8')
    fs.writeFileSync(
      path.join(sessDir, 'main.jsonl'),
      JSON.stringify({
        schema: 2,
        kind: 'call',
        workspace: 'D:/works/a',
        root_session: 'sess-1',
        session: 'sess-1',
        tool: 'blender_py',
        ms: 30,
        wait_ms: 5,
        exec_ms: 20,
        ok: true,
      }) + '\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(sessDir, 'sub_sub1.jsonl'),
      JSON.stringify({
        schema: 2,
        kind: 'call',
        workspace: 'D:/works/a',
        root_session: 'sess-1',
        session: 'sess-1-sub',
        tool: 'blender_see',
        ms: 15,
        wait_ms: 0,
        exec_ms: 10,
        ok: true,
      }) + '\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(sessDir, 'events.jsonl'),
      JSON.stringify({
        schema: 2,
        kind: 'job_transition',
        workspace: 'D:/works/a',
        root_session: 'sess-1',
        ok: true,
      }) + '\n',
      'utf8',
    )

    const files = collectTraceFiles([root])
    expect(files.map((f: string) => path.basename(f)).sort()).toEqual([
      'events.jsonl',
      'main.jsonl',
      'sub_sub1.jsonl',
    ])
    const records = files.flatMap((f: string) => parseJsonlText(fs.readFileSync(f, 'utf8')).records)
    const summary = summarizeTraceRecords(records)
    expect(summary.workspaces).toBe(1)
    expect(summary.rootSessions).toBe(1)
    expect(summary.sessions).toBe(2)
    expect(summary.eventCounts).toEqual({ call: 2, jobTransition: 1, event: 0 })
    expect(summary.waitMs.p50).toBe(0)
    expect(summary.execMs.p95).toBe(20)
  })
})
