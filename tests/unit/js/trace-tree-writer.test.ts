import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { EXEC_CTX, callerFromExec, callerHeaders } from '../../../src/host/exec-context.js'
import { callerFromRequest } from '../../../runtime/http/caller.js'
import { createRouter } from '../../../runtime/http/router.js'
import { json, readBody } from '../../../runtime/http/response.js'
import { createSessionTreeTracker } from '../../../runtime/http/trace-tree.js'
import { createTraceDirectoryWriter } from '../../../runtime/http/trace-writer.js'
import { sanitizeSessionId } from '../../../runtime/http/trace.js'
import type { TraceDispatchTarget, TraceSink } from '../../../runtime/http/trace.js'
import {
  readTraceConfig,
  resolveTracePolicy,
  updateTraceConfig,
  workspaceSlug,
} from '../../../runtime/core/sessions/trace-policy.js'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import { parseJsonlText } from '../../../scripts/trace-summary.mjs'

const TMP: string[] = []
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-tree-'))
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

function postAct(
  server: http.Server,
  headers: Record<string, string>,
  body: Record<string, unknown> = { code: 'import bpy' },
): Promise<number> {
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('server not listening')
  const raw = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: addr.port,
        path: '/act',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
          ...headers,
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode || 0))
      },
    )
    req.on('error', reject)
    req.end(raw)
  })
}

describe('host -> gateway workspace and parent session propagation', () => {
  it('encodes non-ASCII workspace paths safely in headers and decodes them on Gateway', () => {
    const tmp = makeTmp()
    const ws = path.join(tmp, '项目-测试工作区')
    fs.mkdirSync(ws, { recursive: true })
    const exec = {
      callId: 'call-1',
      agent: {
        id: 'sub-1',
        role: 'subagent',
        parentAgentId: 'main-1',
        turnId: 'turn-2',
        session: {
          id: 'sess-sub-1',
          cwd: ws,
          parentSessionId: 'sess-main-1',
          rootSessionId: 'sess-main-1',
        },
      },
    }
    const caller = callerFromExec(exec)
    expect(caller.workspace).toBe(path.resolve(ws))
    expect(caller.parentSessionId).toBe('sess-main-1')
    expect(caller.rootSessionId).toBe('sess-main-1')

    const headers = EXEC_CTX.run({ caller }, () => callerHeaders())
    expect(headers['x-dsh-workspace']).toBe(encodeURIComponent(path.resolve(ws)))
    expect(headers['x-dsh-parent-session-id']).toBe('sess-main-1')
    expect(headers['x-dsh-root-session-id']).toBe('sess-main-1')

    const parsed = callerFromRequest({ headers } as unknown as http.IncomingMessage)
    expect(parsed?.workspace).toBe(path.resolve(ws))
    expect(parsed?.parentSessionId).toBe('sess-main-1')
    expect(parsed?.rootSessionId).toBe('sess-main-1')

    // DSH 真实子代理：血缘在 session.header.parentSession 与 origin='subagent'
    const dshSubCaller = callerFromExec({
      agent: {
        id: 'sess-sub-real',
        session: {
          id: 'sess-sub-real',
          header: { cwd: ws, parentSession: 'sess-main-1', origin: 'subagent' },
        },
      },
    })
    expect(dshSubCaller.role).toBe('subagent')
    expect(dshSubCaller.parentSessionId).toBe('sess-main-1')
  })
})

describe('3 workspaces x 3 sessions x 3 subagents tree routing and directory writer', () => {
  it('routes main and subagent records into the same session dir with separate files and no date prefix', async () => {
    const root = makeTmp()
    const cfgFile = path.join(root, 'dsh-blender.trace.json')
    const globalDir = path.join(root, 'global-trace')
    const wsADir = path.join(root, 'ws-a-custom-trace')
    const wsA = 'D:/works/project-a'
    const wsB = 'D:/works/project-b'
    const wsC = 'D:/works/project-c'

    updateTraceConfig({ scope: 'global', level: 'metrics', dir: globalDir }, { file: cfgFile })
    updateTraceConfig(
      { scope: 'workspace', target: wsA, level: 'diagnostic', dir: wsADir },
      { file: cfgFile },
    )
    updateTraceConfig({ scope: 'workspace', target: wsB, level: 'off' }, { file: cfgFile })
    updateTraceConfig({ scope: 'session', target: 'sess-3', level: 'full' }, { file: cfgFile })

    const cfg = readTraceConfig(cfgFile, globalDir)
    const tracker = createSessionTreeTracker()
    const writer = createTraceDirectoryWriter()
    const registry = new SessionRegistry(() => [{ instanceId: 'inst-1', ready: true }])

    // sess-3 登记为 user-gui owner 并给 sub3 授权（不带 parentAgentId，模拟 grant 反查场景）
    const main3 = {
      hostId: 'h1',
      dshSessionId: 'sess-3',
      agentId: 'agent-s3',
      role: 'main' as const,
    }
    const sub3Caller = {
      hostId: 'h1',
      dshSessionId: 'sess-3-sub',
      agentId: 'sub3',
      role: 'subagent' as const,
    }
    const attached = registry.attach(main3, { instanceId: 'inst-1' })
    expect(attached.ok).toBe(true)
    if (attached.ok) {
      const g = registry.grant(main3, String(attached.session.id), ['collection:COL_A'], sub3Caller)
      expect(g.ok).toBe(true)
    }

    const sink: TraceSink = {
      mode: '1',
      resolveFor(caller, reg): TraceDispatchTarget | null {
        const res = tracker.resolve(caller, reg)
        const policy = resolveTracePolicy(cfg, {
          rootSessionId: res.rootSessionId,
          workspace: res.workspace,
        })
        if (policy.level === 'off') return null
        return { ...res, policy }
      },
      recordTo(target, entry): Promise<void> {
        const sessionDir =
          target.policy.sessionDir ||
          path.join(target.policy.dir, sanitizeSessionId(target.rootSessionId))
        return writer.writeRecord(
          {
            sessionDir,
            fileName: target.fileName,
            meta: {
              rootSessionId: target.rootSessionId,
              workspace: target.workspace,
              agents: target.agents,
              level: target.policy.level,
            },
          },
          entry as unknown as Record<string, unknown>,
        )
      },
      record: () => Promise.resolve(),
      flush: () => writer.flush(),
    }

    const router = createRouter({
      HOST: '127.0.0.1',
      PORT: 0,
      bump: () => {},
      sessionRegistry: registry,
      trace: sink,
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
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))

    try {
      await Promise.all([
        // Workspace A: sess-1 + Sub1
        postAct(server, {
          'x-dsh-host-id': 'h1',
          'x-dsh-session-id': 'sess-1',
          'x-dsh-agent-id': 'agent-s1',
          'x-dsh-agent-role': 'main',
          'x-dsh-workspace': encodeURIComponent(wsA),
        }),
        postAct(server, {
          'x-dsh-host-id': 'h1',
          'x-dsh-session-id': 'sess-1-sub',
          'x-dsh-agent-id': 'sub1',
          'x-dsh-agent-role': 'subagent',
          'x-dsh-parent-agent-id': 'agent-s1',
          'x-dsh-workspace': encodeURIComponent(wsA),
        }),
        // Workspace B (off): sess-2 + Sub2
        postAct(server, {
          'x-dsh-host-id': 'h1',
          'x-dsh-session-id': 'sess-2',
          'x-dsh-agent-id': 'agent-s2',
          'x-dsh-agent-role': 'main',
          'x-dsh-workspace': encodeURIComponent(wsB),
        }),
        postAct(server, {
          'x-dsh-host-id': 'h1',
          'x-dsh-session-id': 'sess-2-sub',
          'x-dsh-agent-id': 'sub2',
          'x-dsh-agent-role': 'subagent',
          'x-dsh-parent-session-id': 'sess-2',
          'x-dsh-workspace': encodeURIComponent(wsB),
        }),
        // Workspace C: sess-3 (session override=full) + Sub3 (no workspace header, grant lookup)
        postAct(server, {
          'x-dsh-host-id': 'h1',
          'x-dsh-session-id': 'sess-3',
          'x-dsh-agent-id': 'agent-s3',
          'x-dsh-agent-role': 'main',
          'x-dsh-workspace': encodeURIComponent(wsC),
        }),
      ])
      // Sub3 在 sess-3 登记 workspace 后发请求，不带 workspace 和 parentAgentId，仅靠 grant 反查
      await postAct(server, {
        'x-dsh-host-id': 'h1',
        'x-dsh-session-id': 'sess-3-sub',
        'x-dsh-agent-id': 'sub3',
        'x-dsh-agent-role': 'subagent',
      })
      // 孤儿 subagent
      await postAct(server, {
        'x-dsh-host-id': 'h1',
        'x-dsh-session-id': 'sess-orphan',
        'x-dsh-agent-id': 'sub-orphan',
        'x-dsh-agent-role': 'subagent',
      })

      await sink.flush()

      // 1. Workspace A: sess-1 目录含 meta.json, main.jsonl, sub_sub1.jsonl（无日期前缀）
      const s1Dir = path.join(wsADir, 'sess-1')
      const s1Files = fs.readdirSync(s1Dir).sort()
      expect(s1Files).toEqual(['main.jsonl', 'meta.json', 'sub_sub1.jsonl'])
      const meta1 = JSON.parse(fs.readFileSync(path.join(s1Dir, 'meta.json'), 'utf8'))
      expect(meta1.root_session).toBe('sess-1')
      expect(meta1.workspace).toBe(wsA)
      expect(meta1.level).toBe('diagnostic')
      expect(meta1.agents).toContain('agent-s1(main)')
      expect(meta1.agents).toContain('sub1(subagent)')

      // 2. Workspace B: off -> 不存在任何文件
      expect(fs.existsSync(path.join(globalDir, workspaceSlug(wsB)))).toBe(false)

      // 3. Workspace C: sess-3 目录含 main.jsonl + sub_sub3.jsonl（继承 wsC）
      const s3Dir = path.join(globalDir, workspaceSlug(wsC), 'sess-3')
      expect(fs.readdirSync(s3Dir).sort()).toEqual(['main.jsonl', 'meta.json', 'sub_sub3.jsonl'])
      const sub3Recs = parseJsonlText(
        fs.readFileSync(path.join(s3Dir, 'sub_sub3.jsonl'), 'utf8'),
      ).records
      expect(sub3Recs.length).toBe(1)
      expect(sub3Recs[0].root_session).toBe('sess-3')
      expect(sub3Recs[0].workspace).toBe(wsC)

      // 4. 孤儿 subagent 回落 _default/sess-orphan 并标 orphan: true
      const orphanFile = path.join(globalDir, '_default', 'sess-orphan', 'sub_sub-orphan.jsonl')
      const orphanRecs = parseJsonlText(fs.readFileSync(orphanFile, 'utf8')).records
      expect(orphanRecs[0].orphan).toBe(true)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('keeps midnight-crossing records in one file and rotates at maxFileBytes', async () => {
    const dir = makeTmp()
    const sessionDir = path.join(dir, 'sess-rotate')
    const writer = createTraceDirectoryWriter({ maxFileBytes: 180 })
    const meta = {
      rootSessionId: 'sess-rotate',
      workspace: null,
      agents: ['a(main)'],
      level: 'metrics',
    }
    await writer.writeRecord(
      { sessionDir, fileName: 'main.jsonl', meta },
      { ts: '2026-12-10T23:59:59.000Z', n: 1, pad: 'x'.repeat(80) },
    )
    await writer.writeRecord(
      { sessionDir, fileName: 'main.jsonl', meta },
      { ts: '2026-12-11T00:00:01.000Z', n: 2, pad: 'y'.repeat(80) },
    )
    await writer.flush()
    const files = fs.readdirSync(sessionDir).sort()
    expect(files).toEqual(['main.1.jsonl', 'main.jsonl', 'meta.json'])
  })

  it('resolves grandchild subagent via parentAgentId to the same root session', () => {
    const tracker = createSessionTreeTracker()
    tracker.resolve({
      hostId: 'h1',
      dshSessionId: 'root-1',
      agentId: 'main-a',
      role: 'main',
      workspace: 'D:/works/proj',
    })
    const child = tracker.resolve({
      hostId: 'h1',
      dshSessionId: 'sub-1',
      agentId: 'sub-a',
      role: 'subagent',
      parentSessionId: 'root-1',
    })
    const grandchild = tracker.resolve({
      hostId: 'h1',
      dshSessionId: 'sub-2',
      agentId: 'sub-b',
      role: 'subagent',
      parentAgentId: 'sub-a',
    })
    expect(child.rootSessionId).toBe('root-1')
    expect(grandchild.rootSessionId).toBe('root-1')
    expect(grandchild.orphan).toBe(false)
    expect(grandchild.workspace).toBe('D:/works/proj')
  })
})
