import type { ServerResponse, IncomingMessage } from 'node:http'
import { errorMessage, errorField } from '../foundation/json.js'
import { normalizeAvailability } from '../core/availability.js'
import { currentTrace, recordTraceRequestBody, recordTraceResponse } from './trace.js'
// HTTP 响应原语：JSON / ndjson 流式 / 请求体读取 / 宿主 CORS。
// 状态码、content-type、cache-control、心跳间隔（15 s）、body 上限（4 MiB）全部不变。
/**
 * `origin`：浏览器也要读的路由（面板的 /health、/status、/doctor）把请求的 Origin 传进来，
 * 响应就带 §1.1 的宿主 CORS 允许名单；不传（终端 / 宿主调用）时响应头与以前逐字相同。
 * 归一化与 trace 响应记录不因 CORS 而变 —— 这是它与 `hostJson` 的唯一区别。
 */
function json(res: ServerResponse, code: number, obj: unknown, origin?: unknown): void {
  const normalized = normalizeAvailability(obj)
  const body = JSON.stringify(normalized)
  recordTraceResponse(normalized, body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(origin === undefined ? {} : hostCorsHeaders(origin)),
  })
  res.end(body)
}
/**
 * 流式响应（ndjson）—— 长任务必需：客户端 fetch 的响应头超时默认 300 s（实测 UND_ERR_HEADERS_TIMEOUT），
 * 而服务端要等子进程跑完才回包 → 长任务必然踩超时。这里立刻发响应头 + 周期心跳，最后一行才是结果。
 */
async function streamJson(
  res: ServerResponse,
  producer: () => Promise<unknown>,
  hbMs = 15000,
): Promise<unknown> {
  const t0 = Date.now()
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-dsh-stream': '1',
  })
  let done = false
  const hb = setInterval(() => {
    if (done) return
    try {
      res.write(JSON.stringify({ heartbeat: true, elapsedMs: Date.now() - t0 }) + '\n')
    } catch (e) {
      /* 客户端断了就算了 */
    }
  }, hbMs)
  let obj: unknown
  try {
    obj = await producer()
  } catch (e) {
    obj = normalizeAvailability({
      ok: false,
      error: errorMessage(e),
      diagnosis: errorField(e, 'diagnosis') || null,
    })
  }
  done = true
  clearInterval(hb)
  const finalLine = JSON.stringify(obj)
  recordTraceResponse(obj, finalLine)
  try {
    res.write(finalLine + '\n')
  } catch (e) {
    /* ignore */
  }
  res.end()
  return obj
}

function readBody(req: IncomingMessage, limit = 1 << 22): Promise<string> {
  const traceCap = currentTrace()
  return new Promise((resolve, reject) => {
    let n = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      n += c.length
      if (n > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (traceCap) recordTraceRequestBody(text, traceCap)
      resolve(text)
    })
    req.on('error', reject)
  })
}
// CORS 控制浏览器对响应的读取，不是身份验证，也不阻止非浏览器客户端伪造 Origin。
const HOST_ORIGIN_RE = /^(http:\/\/(127\.0\.0\.1|localhost)(:\d+)?|dsh-app:\/\/app)$/
function hostCorsHeaders(origin: unknown): Record<string, string> {
  const h: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  }
  if (origin && HOST_ORIGIN_RE.test(String(origin)))
    h['Access-Control-Allow-Origin'] = String(origin)
  return h
}
function hostJson(res: ServerResponse, code: number, obj: unknown, origin?: unknown): void {
  res.writeHead(
    code,
    Object.assign(
      { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      hostCorsHeaders(origin),
    ),
  )
  res.end(JSON.stringify(obj))
}
function hostErrText(e: unknown): string {
  return errorMessage(e)
}
/** `@` 提及的 limit：夹到 [1,1000]，默认 200（旧 viewstore 口径，路由还在用）。 */
function clampItemsLimit(v: unknown, dflt = 200): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.max(1, Math.min(1000, Math.round(n)))
}
function hostNormEmpty(v: unknown): unknown {
  return v === '' || v == null ? null : v
}

export {
  json,
  streamJson,
  readBody,
  hostCorsHeaders,
  hostJson,
  hostErrText,
  clampItemsLimit,
  hostNormEmpty,
}
