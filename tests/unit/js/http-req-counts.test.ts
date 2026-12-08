import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRouter } from '../../../runtime/http/router.js'
import type { RouteDef } from '../../../runtime/http/router.js'
import { json } from '../../../runtime/http/response.js'
import {
  bump,
  MAX_REQ_COUNTS,
  REQ_COUNTS_MISS,
  REQ_COUNTS_OVERFLOW,
  reqCounts,
} from '../../../runtime/http/config.js'

// Issue #74: reqCounts is a diagnostics map, but it was keyed by the raw request
// path *before* route matching. Every 404 and every dynamic path segment (a
// preview token, a job id in a query-less path) added a permanent key, so a
// long-lived Gateway grew a map nobody ever read.

const HOST = '127.0.0.1'
const reply =
  (route: string) =>
  (_req: unknown, res: unknown): unknown => {
    json(res as Parameters<typeof json>[0], 200, { ok: true, route })
    return { ok: true, route }
  }
const routes: RouteDef[] = [
  { exact: '/status', fn: reply('status') },
  { prefix: '/preview/', fn: reply('preview') },
  { paths: ['/a', '/b'], fn: reply('paths') },
]

let server: http.Server | null = null
let port = 0

beforeEach(async () => {
  reqCounts.clear()
  server = http.createServer(createRouter({ HOST, PORT: 0, bump, routes }))
  await new Promise<void>((resolve, reject) => {
    server?.once('error', reject)
    server?.listen(0, HOST, () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('server did not bind')
  port = address.port
})

afterEach(async () => {
  const current = server
  server = null
  if (!current) return
  await new Promise<void>((resolve) => current.close(() => resolve()))
  reqCounts.clear()
})

async function get(path: string): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const req = http.request({ hostname: HOST, port, path, method: 'GET' }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode || 0))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('request counting is bounded (issue #74)', () => {
  it('collapses 500 distinct 404 URLs into one miss bucket', async () => {
    for (let index = 0; index < 500; index += 1) {
      expect(await get('/gone/' + index + '-' + index.toString(36) + 'x')).toBe(404)
    }
    expect(reqCounts.get(REQ_COUNTS_MISS)).toBe(500)
    expect(reqCounts.size).toBe(1)
  })

  it('keys a prefix route by its template so dynamic segments cannot grow the map', async () => {
    for (let index = 0; index < 200; index += 1) {
      expect(await get('/preview/token-' + index)).toBe(200)
    }
    expect([...reqCounts.keys()]).toEqual(['/preview/'])
    expect(reqCounts.get('/preview/')).toBe(200)
  })

  it('keeps the matched path for exact and paths routes', async () => {
    expect(await get('/status')).toBe(200)
    expect(await get('/a')).toBe(200)
    expect(await get('/b')).toBe(200)
    expect(reqCounts.get('/status')).toBe(1)
    expect(reqCounts.get('/a')).toBe(1)
    expect(reqCounts.get('/b')).toBe(1)
    expect(reqCounts.size).toBe(3)
  })

  it('caps the map even for direct callers that bump raw paths', () => {
    for (let index = 0; index < 400; index += 1) bump('/raw-' + index)
    expect(reqCounts.size).toBeLessThanOrEqual(MAX_REQ_COUNTS + 1)
    expect(reqCounts.get(REQ_COUNTS_OVERFLOW)).toBeGreaterThan(0)
  })
})
