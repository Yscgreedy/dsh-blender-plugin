import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { pkgPath } from './pkg'

// Shared integration harness: a real lib/runtime/gateway.js on an ephemeral port with
// a throw-away workDir, plus a small fetch wrapper. Integration never touches the
// user's live 9877 backend or the fixed 9876 addon port.

export async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as net.AddressInfo
      server.close(() => resolve(address.port))
    })
  })
}

export interface Backend {
  base: string
  port: number
  workDir: string
  child: ChildProcessWithoutNullStreams
  log: () => string
  post: (
    route: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<{ status: number; json: any }>
  get: (route: string, headers?: Record<string, string>) => Promise<{ status: number; json: any }>
  stop: () => Promise<void>
}

export async function startBackend(
  options: {
    env?: Record<string, string>
    workDir?: string
    addonPort?: number
  } = {},
  _attempt = 0,
): Promise<Backend> {
  const port = await freePort()
  const workDir = options.workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-it-'))
  let log = ''
  const child = spawn(
    process.execPath,
    [pkgPath('lib', 'runtime', 'gateway.js'), '--port', String(port)],
    {
      cwd: pkgPath(),
      env: Object.assign(
        {},
        process.env,
        {
          DSH_BLENDER_WORKDIR: workDir,
          DSH_BLENDER_GATEWAY_PORT: String(port),
          DSH_BLENDER_ADDON_HOST: '127.0.0.1',
          ...(options.addonPort ? { DSH_BLENDER_ADDON_PORT: String(options.addonPort) } : {}),
        },
        options.env || {},
      ),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ) as unknown as ChildProcessWithoutNullStreams
  child.stdout?.on('data', (chunk) => {
    log += chunk.toString()
  })
  child.stderr?.on('data', (chunk) => {
    log += chunk.toString()
  })
  const base = 'http://127.0.0.1:' + String(port)
  const deadline = Date.now() + 15000
  let up = false
  let healthDetail = ''
  while (Date.now() < deadline) {
    // 子进程已退出（端口被抢 / 启动崩溃）就没必要等满 15s。
    if (child.exitCode !== null) break
    try {
      const response = await fetch(base + '/health')
      if (response.ok) {
        // 必须确认是本插件的 JSON 回执：freePort() 先关探测 socket 再 spawn，
        // 并行 worker 可能拿到同一个 ephemeral 端口——抢输的那个会「健康检查」到
        // 另一个测试的纯文本 'ok' 服务器，然后在断言处炸成 JSON.parse('ok')。
        const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
        if (body && body.ok === true) {
          up = true
          break
        }
        healthDetail = 'health 不是后端 JSON：' + JSON.stringify(body).slice(0, 80)
      }
    } catch (e) {
      healthDetail = String(e)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (!up) {
    child.kill('SIGKILL')
    // 端口竞争是 ephemeral 分配的固有小概率事件：换一个端口重试，而不是把
    // 别人服务器的响应当成自己的后端（那会变成与代码无关的 flaky）。
    if (_attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return startBackend(options, _attempt + 1)
    }
    throw new Error(
      'backend did not become healthy: ' +
        log.slice(-1000) +
        (healthDetail ? ' (' + healthDetail + ')' : ''),
    )
  }
  const post = async (route: string, body?: unknown, headers?: Record<string, string>) => {
    const response = await fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(headers || {}) },
      body: JSON.stringify(body || {}),
    })
    return { status: response.status, json: await response.json() }
  }
  const get = async (route: string, headers?: Record<string, string>) => {
    const response = await fetch(base + route, { headers: headers || {} })
    return { status: response.status, json: await response.json() }
  }
  return {
    base,
    port,
    workDir,
    child,
    log: () => log,
    post,
    get,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        await Promise.race([
          new Promise((resolve) => child.once('exit', resolve)),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ])
        if (child.exitCode === null) child.kill('SIGKILL')
      }
      try {
        fs.rmSync(workDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    },
  }
}

/**
 * In-process Gateway harness.
 *
 * `startInProcessBackend()` builds a *fresh* Gateway app through the same factory the
 * real entry uses (lib/runtime/gateway/app.js -> createGatewayApp/startGateway) and
 * listens on its own ephemeral loopback port. Each call gets its own SessionRegistry /
 * JobQueue / AddonGateway / engine, so a test that needs an empty session table, a
 * clean addon roster, or a first request on a cold app gets exactly that — the
 * isolation a new child process gave us, without paying ~1 s of node startup per test.
 *
 * Scope of the isolation (checked against runtime/**): everything a session test
 * touches (sessions, grants, locks, human edits, presence, addon instances, jobs,
 * trace writers) lives on the app object created here. Two process-global pieces stay
 * shared and must therefore not be asserted across tests in one worker:
 *   - the single write lease in runtime/http/lease.js (holder-based /lease, /release),
 *   - the diagnostic counters stats / reqCounts in runtime/http/config.js.
 * Files that assert on those — or on a real process boundary (backend.child.pid,
 * host-owned Gateway lifecycle, startup stdout, port-conflict exit code) — keep using
 * startBackend().
 *
 * Config is read once per worker process, so per-test env overrides
 * (DSH_BLENDER_VIRTUAL_GUI, DSH_BLENDER_EXE, ...) also still need startBackend().
 */
export type InProcessBackend = Omit<Backend, 'child'>

interface GatewayModules {
  createGatewayApp: (opts: { port: number; selfExit: boolean }) => {
    close: () => void
    server: { closeAllConnections?: () => void }
  }
  startGateway: (app: unknown) => Promise<{ ok?: boolean; error?: unknown }>
  stopGateway: (app: unknown) => void
}

let inProcessGateway: Promise<GatewayModules> | null = null
let inProcessWorkDir: string | null = null

function prepareInProcessEnv(): void {
  if (!inProcessWorkDir) {
    inProcessWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-it-inproc-'))
    process.once('exit', () => {
      try {
        if (inProcessWorkDir) fs.rmSync(inProcessWorkDir, { recursive: true, force: true })
      } catch (e) {
        /* ignore */
      }
    })
  }
  // The runtime resolves its workDir once at module load; point it at a throw-away
  // directory before the first import so tests never write owner/trace/ledger files
  // into the user's real runtime directory.
  if (!process.env.DSH_BLENDER_WORKDIR) process.env.DSH_BLENDER_WORKDIR = inProcessWorkDir
}

async function loadGatewayModules(): Promise<GatewayModules> {
  if (!inProcessGateway) {
    prepareInProcessEnv()
    inProcessGateway = (async () => {
      const appMod = (await import(
        /* @vite-ignore */ pathToFileURL(pkgPath('lib', 'runtime', 'gateway', 'app.js')).href
      )) as Record<string, unknown>
      const lifecycleMod = (await import(
        /* @vite-ignore */ pathToFileURL(pkgPath('lib', 'runtime', 'gateway', 'lifecycle.js')).href
      )) as Record<string, unknown>
      return {
        createGatewayApp: appMod.createGatewayApp as GatewayModules['createGatewayApp'],
        startGateway: lifecycleMod.startGateway as GatewayModules['startGateway'],
        stopGateway: lifecycleMod.stopGateway as GatewayModules['stopGateway'],
      }
    })()
  }
  return await inProcessGateway
}

export async function startInProcessBackend(): Promise<InProcessBackend> {
  const mods = await loadGatewayModules()
  const workDir = process.env.DSH_BLENDER_WORKDIR || ''
  let lastError: unknown = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort()
    const app = mods.createGatewayApp({ port, selfExit: false })
    const started = await mods.startGateway(app)
    if (!started || started.ok !== true) {
      lastError = started && started.error
      try {
        mods.stopGateway(app)
      } catch (e) {
        /* ignore */
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
      continue
    }
    const base = 'http://127.0.0.1:' + String(port)
    const deadline = Date.now() + 5000
    let up = false
    while (Date.now() < deadline) {
      try {
        const response = await fetch(base + '/health')
        if (response.ok) {
          const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
          if (body && body.ok === true) {
            up = true
            break
          }
        }
      } catch (e) {
        /* not listening yet */
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    if (!up) {
      lastError = 'health did not answer'
      try {
        mods.stopGateway(app)
      } catch (e) {
        /* ignore */
      }
      continue
    }
    const post = async (route: string, body?: unknown, headers?: Record<string, string>) => {
      const response = await fetch(base + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(headers || {}) },
        body: JSON.stringify(body || {}),
      })
      return { status: response.status, json: await response.json() }
    }
    const get = async (route: string, headers?: Record<string, string>) => {
      const response = await fetch(base + route, { headers: headers || {} })
      return { status: response.status, json: await response.json() }
    }
    let stopped = false
    return {
      base,
      port,
      workDir,
      log: () => '',
      post,
      get,
      async stop() {
        if (stopped) return
        stopped = true
        try {
          mods.stopGateway(app)
        } finally {
          try {
            app.server.closeAllConnections?.()
          } catch (e) {
            /* ignore */
          }
        }
      },
    }
  }
  throw new Error('in-process backend did not start: ' + JSON.stringify(lastError))
}
