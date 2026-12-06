import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRouter } from '../../../runtime/http/router.js'
import { json, readBody } from '../../../runtime/http/response.js'
import { createTraceRecorder } from '../../../runtime/http/trace.js'
import { parseJsonlText } from '../../../scripts/trace-summary.mjs'

// 端到端：路由器拿到的是**可换的 sink**，面板切到 off 之后下一次真实调用不再落盘。
//
// 这条用例防的是「面板改了配置、录制器没换」——那才是最坏的结果：人以为关了，数据还在写。

const TMP: string[] = []
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-sink-'))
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

const HEADERS = {
  'x-dsh-host-id': 'host-1',
  'x-dsh-session-id': 'sess-sink',
  'x-dsh-agent-id': 'agent-main',
  'x-dsh-agent-role': 'main',
}

async function sendAct(server: http.Server): Promise<number> {
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('not listening')
  const body = JSON.stringify({ code: 'import bpy' })
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: addr.port,
        path: '/act',
        method: 'POST',
        headers: { ...HEADERS, 'content-type': 'application/json' },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode || 0))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

function traceLines(dir: string): string[] {
  const traceDir = path.join(dir, 'trace')
  if (!fs.existsSync(traceDir)) return []
  const out: string[] = []
  for (const name of fs.readdirSync(traceDir)) {
    out.push(...(parseJsonlText(fs.readFileSync(path.join(traceDir, name), 'utf8')).records as any))
  }
  return out
}

describe('a switchable trace sink on the live router', () => {
  it('stops and resumes writing as the slot changes, without rebuilding the router', async () => {
    const workDir = tmpDir()
    const slot: { current: ReturnType<typeof createTraceRecorder> } = { current: null }
    let recordCalls = 0
    const sink = {
      get mode() {
        return slot.current ? slot.current.mode : ('off' as const)
      },
      record: (entry: any) => {
        recordCalls += 1
        return slot.current ? slot.current.record(entry) : Promise.resolve()
      },
      flush: () => (slot.current ? slot.current.flush() : Promise.resolve()),
    }
    const router = createRouter({
      HOST: '127.0.0.1',
      PORT: 0,
      bump: () => {},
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
      // ① 装配时 off：一次调用都不落盘，且 router 快路径不调用 sink.record
      expect(await sendAct(server)).toBe(200)
      expect(traceLines(workDir).length).toBe(0)
      expect(recordCalls).toBe(0)

      // ② 面板打开（等价于 trace_set mode=1）：下一次调用就记下来
      slot.current = createTraceRecorder({ mode: '1', workDir })
      expect(await sendAct(server)).toBe(200)
      await slot.current!.flush()
      expect(traceLines(workDir).length).toBe(1)
      expect(recordCalls).toBe(1)

      // ③ 面板关掉：不再增长，且 mode 现读为 off，router 快路径不再调用 sink.record
      slot.current!.setMode('off')
      expect(sink.mode).toBe('off')
      expect(await sendAct(server)).toBe(200)
      await slot.current!.flush()
      expect(traceLines(workDir).length).toBe(1)
      expect(recordCalls).toBe(1)

      // ④ 换整个 recorder（off → verbose 的真实路径）：继续追加同一个文件
      slot.current = createTraceRecorder({ mode: 'verbose', workDir })
      expect(await sendAct(server)).toBe(200)
      await slot.current!.flush()
      expect(traceLines(workDir).length).toBe(2)
      expect(recordCalls).toBe(2)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
