import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRouter } from '../../../runtime/http/router.js'
import { json, readBody } from '../../../runtime/http/response.js'
import { createSessionEventDispatch } from '../../../runtime/http/trace-session-events.js'
import { createTraceDirectoryWriter } from '../../../runtime/http/trace-writer.js'
import { buildV2TraceRecord } from '../../../runtime/http/trace-v2.js'
import { runWithTrace } from '../../../runtime/http/trace.js'
import type { TraceCapture, TraceDispatchTarget, TraceSink } from '../../../runtime/http/trace.js'
import { waitForAddonInstance } from '../../../runtime/core/sessions/virtual-gui.js'
import { startVirtualGuiGate } from '../../../runtime/core/sessions/display-gate.js'
import { resetConsentRequests } from '../../../runtime/core/sessions/consent-requests.js'
import { resetConsentPolicyCache } from '../../../runtime/core/sessions/consent-policy.js'
import type { DisplayCapabilities } from '../../../runtime/display/types.js'
import {
  collectTraceFiles,
  parseJsonlText,
  summarizeTraceRecords,
} from '../../../scripts/trace-summary.mjs'

const TMP: string[] = []
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-events-'))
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

function makeTarget(
  sessionDir: string,
  level: TraceDispatchTarget['policy']['level'],
  agents: string[],
): TraceDispatchTarget {
  return {
    rootSessionId: 'sess-1',
    workspace: 'D:/works/a',
    orphan: false,
    fileName: 'main.jsonl',
    agents,
    policy: {
      level,
      errorsOnly: false,
      dir: path.dirname(sessionDir),
      sessionDir,
      source: 'global',
      dirSource: 'global',
    },
  }
}

function readJsonl(file: string): Record<string, unknown>[] {
  return parseJsonlText(fs.readFileSync(file, 'utf8')).records as Record<string, unknown>[]
}

describe('session lifecycle events (#88)', () => {
  it('creates events.jsonl at session init and records session/subagent registration once', async () => {
    const root = makeTmp()
    const sessionDir = path.join(root, 'sess-1')
    const writer = createTraceDirectoryWriter()
    const events = createSessionEventDispatch({
      write: (target, entry) => writer.writeRecord(target, entry),
    })

    events.note(makeTarget(sessionDir, 'diagnostic', ['agent-main(main)']))
    events.note(makeTarget(sessionDir, 'diagnostic', ['agent-main(main)', 'sub-1(subagent)']))
    // 同一个目标再来一次：既不重复建链事件，也不重复登记同一个子代理。
    events.note(makeTarget(sessionDir, 'diagnostic', ['agent-main(main)', 'sub-1(subagent)']))
    await writer.flush()

    expect(fs.readdirSync(sessionDir).sort()).toEqual(['events.jsonl', 'meta.json'])
    const meta = JSON.parse(fs.readFileSync(path.join(sessionDir, 'meta.json'), 'utf8'))
    expect(meta.root_session).toBe('sess-1')
    expect(meta.level).toBe('diagnostic')
    expect(meta.agents.sort()).toEqual(['agent-main(main)', 'sub-1(subagent)'])

    const eventsFile = path.join(sessionDir, 'events.jsonl')
    expect(fs.existsSync(eventsFile)).toBe(true)
    const records = readJsonl(eventsFile)
    expect(records.map((rec) => rec.event)).toEqual(['session_open', 'subagent_registered'])
    expect(records[0]).toMatchObject({
      schema: 2,
      kind: 'event',
      root_session: 'sess-1',
      workspace: 'D:/works/a',
      ok: true,
    })
    expect((records[1].detail as Record<string, unknown>).agent).toBe('sub-1(subagent)')

    // 与 scripts/trace-summary.mjs 的口径一致：生命周期事件计入 kind=event，不算调用。
    const summary = summarizeTraceRecords(records)
    expect(summary.eventCounts).toEqual({ call: 0, jobTransition: 0, event: 2 })
    expect(summary.rootSessions).toBe(1)
    expect(collectTraceFiles([root]).map((f: string) => path.basename(f))).toContain('events.jsonl')
  })

  it('stays silent for the metrics level (no lifecycle directory, no events.jsonl)', async () => {
    const root = makeTmp()
    const sessionDir = path.join(root, 'sess-metrics')
    const writer = createTraceDirectoryWriter()
    const events = createSessionEventDispatch({
      write: (target, entry) => writer.writeRecord(target, entry),
    })
    events.note(makeTarget(sessionDir, 'metrics', ['agent-main(main)']))
    await writer.flush()
    expect(fs.existsSync(sessionDir)).toBe(false)
  })

  it('records a session for a full-level subagent even when the main agent never called', async () => {
    const root = makeTmp()
    const sessionDir = path.join(root, 'sess-sub-first')
    const writer = createTraceDirectoryWriter()
    const events = createSessionEventDispatch({
      write: (target, entry) => writer.writeRecord(target, entry),
    })
    events.note(makeTarget(sessionDir, 'full', ['sub-9(subagent)']))
    await writer.flush()
    const records = readJsonl(path.join(sessionDir, 'events.jsonl'))
    expect(records.map((rec) => rec.event)).toEqual(['session_open'])
    expect((records[0].detail as Record<string, unknown>).agents).toEqual(['sub-9(subagent)'])
  })
})

describe('gateway call wait/exec split (#88)', () => {
  it('splits a slow /lease call into handshake wait plus execution time', async () => {
    const root = makeTmp()
    const sessionDir = path.join(root, 'sess-1')
    const writer = createTraceDirectoryWriter()
    const target = makeTarget(sessionDir, 'diagnostic', ['agent-main(main)'])
    const sink: TraceSink = {
      mode: 'verbose',
      resolveFor: () => target,
      recordTo: (t, entry) =>
        writer.writeRecord({ sessionDir: t.policy.sessionDir!, fileName: t.fileName }, entry),
      record: () => Promise.resolve(),
      flush: () => writer.flush(),
    }
    const router = createRouter({
      HOST: '127.0.0.1',
      PORT: 0,
      bump: () => {},
      trace: sink,
      routes: [
        {
          method: 'POST',
          paths: ['/lease'],
          fn: async (req, res) => {
            await readBody(req)
            // 30s addon_handshake_timeout 的最小化替身：调用在“等 addon 连接”。
            await waitForAddonInstance(() => [], 'vgui-none', 80)
            json(res, 200, { ok: false, error_code: 'addon_handshake_timeout' })
          },
        },
      ],
    })
    const server = http.createServer(router)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('server not listening')
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: addr.port,
            path: '/lease',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-dsh-host-id': 'h1',
              'x-dsh-session-id': 'sess-1',
              'x-dsh-agent-id': 'agent-main',
              'x-dsh-agent-role': 'main',
            },
          },
          (res) => {
            res.resume()
            res.on('end', () => resolve())
          },
        )
        req.on('error', reject)
        req.end('{}')
      })
      await writer.flush()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    const records = readJsonl(path.join(sessionDir, 'main.jsonl'))
    expect(records).toHaveLength(1)
    const rec = records[0] as { ms: number; wait_ms: number; exec_ms: number }
    expect(rec.ms).toBeGreaterThanOrEqual(70)
    expect(rec.wait_ms).toBeGreaterThanOrEqual(60)
    expect(rec.exec_ms).toBeGreaterThan(0)
    expect(rec.wait_ms + rec.exec_ms).toBe(rec.ms)
  })

  it('keeps wait_ms and exec_ms summing to ms in the v2 record builder', () => {
    const cap: TraceCapture = {
      t0: Date.now() - 100,
      route: '/lease',
      method: 'POST',
      caller: null,
      instanceTarget: null,
      verbose: false,
      reqBytes: 0,
      respBytes: 0,
      reqMeta: null,
      respMeta: null,
      waitMs: 60,
    }
    const rec = buildV2TraceRecord(cap, 'metrics').record as {
      ms: number
      wait_ms: number
      exec_ms: number
    }
    expect(rec.wait_ms).toBe(60)
    expect(rec.exec_ms).toBe(rec.ms - 60)
    expect(rec.wait_ms + rec.exec_ms).toBe(rec.ms)
  })
})

const caps = (): DisplayCapabilities => ({
  platform: process.platform,
  provider: 'win-hidden-desktop',
  provider_implemented: true,
  feature: 'on',
  feature_source: 'config',
  enabled: true,
  preview: false,
  hardware_gl: true,
  ready: true,
  needs_approval: false,
  prerequisites: [],
  missing: [],
  reason: null,
  fix: '',
})

function makeCapture(waitMs?: number): TraceCapture {
  return {
    t0: Date.now(),
    route: '/lease',
    method: 'POST',
    caller: {
      hostId: 'h1',
      dshSessionId: 'sess-1',
      agentId: 'agent-main',
      role: 'main',
    },
    instanceTarget: null,
    verbose: false,
    reqBytes: 0,
    respBytes: 0,
    reqMeta: null,
    respMeta: null,
    ...(waitMs === undefined ? {} : { waitMs }),
  }
}

describe('manual consent wait attribution (#88)', () => {
  let consentDir = ''
  let policyFile = ''

  beforeAll(() => {
    consentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-consent-'))
    policyFile = path.join(consentDir, 'policy.json')
    process.env.DSH_BLENDER_CONSENT_DIR = consentDir
    process.env.DSH_BLENDER_CONSENT_POLICY_FILE = policyFile
    process.env.DSH_BLENDER_CONSENT_MIN_INTERVAL_MS = '0'
    fs.writeFileSync(policyFile, JSON.stringify({ virtualGuiConsent: 'manual' }), 'utf8')
    resetConsentPolicyCache()
    resetConsentRequests()
  })

  afterAll(() => {
    delete process.env.DSH_BLENDER_CONSENT_DIR
    delete process.env.DSH_BLENDER_CONSENT_POLICY_FILE
    delete process.env.DSH_BLENDER_CONSENT_MIN_INTERVAL_MS
    resetConsentPolicyCache()
    resetConsentRequests()
    fs.rmSync(consentDir, { recursive: true, force: true })
  })

  it('records how long a parked manual start waited for the human', async () => {
    const cap = makeCapture()
    const result = await runWithTrace(cap, () =>
      startVirtualGuiGate({
        caller: {
          hostId: 'h1',
          dshSessionId: 'sess-1',
          agentId: 'agent-main',
          role: 'main',
        },
        kind: 'virtual-gui',
        capability: caps(),
        existing: null,
        waitMs: 90,
      }),
    )
    expect(result.ok).toBe(false)
    expect(cap.waitMs).toBeGreaterThanOrEqual(60)
    const rec = buildV2TraceRecord(cap, 'diagnostic').record as {
      ms: number
      wait_ms: number
      exec_ms: number
    }
    expect(rec.wait_ms).toBeGreaterThanOrEqual(60)
    expect(rec.wait_ms + rec.exec_ms).toBe(rec.ms)
  })
})
