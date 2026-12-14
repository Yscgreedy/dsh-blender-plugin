import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PKG_ROOT } from './pkg'

/**
 * Shared harness for the contract gates.
 *
 * A contract gate is a CLI program (scripts/check-*.mjs) that reads the repo or a
 * fixture root, prints a report and exits. The old pattern spawned one node process
 * per fixture, so a single file that exercises 5-25 gate behaviours paid the whole
 * module-load cost (including the TypeScript compiler inside check-function-budget)
 * once per call - which is why a handful of contract files set the wall-clock ceiling
 * of the suite. This helper keeps the exact CLI contract (argv, cwd, env, exit status,
 * stdout, stderr) but runs the calls one after another inside one warm node process
 * per test file. The gate module itself is re-evaluated with a cache-busted import for
 * every call, so module-scope constants, file reads and registry parsing are recomputed
 * exactly as a fresh process would; only the already-loaded dependency graph (node
 * builtins plus, for a few gates, typescript or sibling gen-*.mjs helpers) is reused.
 *
 * Safety rails:
 *  - process.exit is intercepted and converted back into an exit status.
 *  - stdout/stderr are captured per call, so report text stays byte-identical.
 *  - a crash, a worker that will not start, or a dead worker falls back to a real
 *    spawnSync call, so a harness fault can only cost speed, never correctness.
 *  - the memo is opt-in ({ cache: true }) and never implicit: a fixture that writes
 *    into a root between two reads would otherwise get the pre-write result back.
 */

export type GateResult = {
  status: number | null
  stdout: string
  stderr: string
  /** stdout parsed as JSON when stdout is JSON, otherwise null. */
  json: any
}

export type GateOptions = {
  /** Working directory for the gate. Defaults to the package root. */
  cwd?: string
  /** Environment overrides layered on top of process.env. */
  env?: Record<string, string | undefined>
  /**
   * Reuse the result of an identical earlier invocation. Off by default: most fixtures
   * write into the same root between calls, and a write is not part of the key, so an
   * implicit cache would hand back a stale read. Opt in only for a call you can prove
   * is a pure read over a tree that nothing mutates in between.
   */
  cache?: boolean
  /** Guard against a wedged gate. Defaults to 180s. */
  timeoutMs?: number
}

type Pending = { resolve: (value: InternalResult) => void; reject: (error: Error) => void }
type WorkerMessage = {
  id?: number
  ready?: boolean
  status?: number | null
  stdout?: string
  stderr?: string
  exited?: boolean
  fatal?: string
}

const WORKER_SOURCE = `import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const FD = 3
let seq = 0

class ExitSignal {
  constructor(code) {
    this.code = code
  }
}

function send(message) {
  fs.writeSync(FD, JSON.stringify(message) + '\\n')
}

function applyEnv(env) {
  if (!env) return null
  const saved = {}
  for (const key of Object.keys(env)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key)
      ? process.env[key]
      : undefined
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = env[key]
  }
  return saved
}

function restoreEnv(saved) {
  if (!saved) return
  for (const key of Object.keys(saved)) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}

async function invoke(request) {
  const out = []
  const err = []
  const savedOut = process.stdout.write
  const savedErr = process.stderr.write
  const savedExit = process.exit
  const savedExitCode = process.exitCode
  const savedArgv = process.argv
  const savedCwd = process.cwd()
  process.stdout.write = function (chunk) {
    out.push(String(chunk))
    return true
  }
  process.stderr.write = function (chunk) {
    err.push(String(chunk))
    return true
  }
  process.exit = function (code) {
    throw new ExitSignal(code === undefined || code === null ? 0 : code)
  }
  process.exitCode = undefined
  process.argv = [process.execPath, request.script].concat(request.args)
  const savedEnv = applyEnv(request.env)
  let status = 0
  let crash = null
  let exited = false
  try {
    if (request.cwd) process.chdir(request.cwd)
    await import(pathToFileURL(request.script).href + '?gate=' + (seq += 1))
  } catch (error) {
    if (error instanceof ExitSignal) {
      status = error.code
      exited = true
    } else {
      crash = error
    }
  }
  if (!crash && status === 0 && typeof process.exitCode === 'number') status = process.exitCode
  const stdout = out.join('')
  let stderr = err.join('')
  if (crash) {
    status = 1
    stderr += String((crash && crash.stack) || crash) + '\\n'
  }
  process.stdout.write = savedOut
  process.stderr.write = savedErr
  process.exit = savedExit
  process.exitCode = savedExitCode
  process.argv = savedArgv
  restoreEnv(savedEnv)
  try {
    process.chdir(savedCwd)
  } catch {
    /* cwd removed by the gate */
  }
  return { status: status, stdout: stdout, stderr: stderr, exited: exited }
}

let queue = Promise.resolve()

async function handle(line) {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  try {
    const result = await invoke(request)
    send({
      id: request.id,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      exited: result.exited,
    })
  } catch (error) {
    send({
      id: request.id,
      status: 1,
      stdout: '',
      stderr: String((error && error.stack) || error) + '\\n',
    })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', function (chunk) {
  buffer += chunk
  let index = buffer.indexOf('\\n')
  while (index >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    index = buffer.indexOf('\\n')
    if (line.trim()) queue = queue.then(function () { return handle(line) })
  }
})
process.stdin.on('end', function () {
  process.exit(0)
})
process.on('unhandledRejection', function (error) {
  send({ fatal: String((error && error.stack) || error) })
})
send({ ready: true })
`

const stats = { invoked: 0, cached: 0, fallback: 0 }

let worker: ChildProcess | null = null
let workerReady: Promise<void> | null = null
let workerBuffer = ''
let workerSeq = 0
const pending = new Map<number, Pending>()
const memo = new Map<string, GateResult>()
const spawnOnly = new Set<string>()

function parseJson(stdout: string): any {
  const text = stdout.trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

type InternalResult = GateResult & { exited?: boolean }

function toResult(status: number | null, stdout: string, stderr: string): InternalResult {
  return { status, stdout, stderr, json: parseJson(stdout) }
}

/**
 * A synchronous gate prints its report and exits. A gate that defers its work to the
 * event loop (fire-and-forget main) would look like "status 0, no output" here, so
 * that shape is treated as untrusted: the script is pinned to real processes and the
 * possibly-leaking worker is recycled.
 */
function looksDeferred(result: InternalResult): boolean {
  return (
    result.status === 0 && result.exited !== true && result.stdout === '' && result.stderr === ''
  )
}

function workerScriptPath(): string {
  const digest = crypto.createHash('sha256').update(WORKER_SOURCE).digest('hex').slice(0, 16)
  const file = path.join(os.tmpdir(), 'dsh-gate-worker-' + digest + '.mjs')
  if (!fs.existsSync(file)) fs.writeFileSync(file, WORKER_SOURCE, 'utf8')
  return file
}

function failAll(error: Error): void {
  const entries = [...pending.values()]
  pending.clear()
  worker = null
  workerReady = null
  workerBuffer = ''
  for (const entry of entries) entry.reject(error)
}

function settle(message: WorkerMessage): void {
  if (message.id === undefined) return
  const entry = pending.get(message.id)
  if (!entry) return
  pending.delete(message.id)
  entry.resolve({
    ...toResult(message.status ?? null, message.stdout ?? '', message.stderr ?? ''),
    exited: message.exited === true,
  })
}

function startWorker(): Promise<void> {
  if (workerReady) return workerReady
  workerReady = new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [workerScriptPath()], {
      cwd: PKG_ROOT,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: process.env,
    })
    let opened = false
    child.on('error', (error) => {
      if (!opened) {
        opened = true
        reject(error as Error)
      }
      failAll(error as Error)
    })
    child.on('exit', (code) => {
      if (!opened) {
        opened = true
        reject(new Error('gate worker exited before ready: ' + String(code)))
      }
      failAll(new Error('gate worker exited with code ' + String(code)))
    })
    // Keep the parent's event loop free: the pipes must not hold the test file open.
    child.stdout?.on('data', () => {})
    child.stderr?.on('data', () => {})
    const channel = child.stdio[3] as NodeJS.ReadableStream | null
    channel?.setEncoding?.('utf8')
    channel?.on('data', (chunk: string | Buffer) => {
      workerBuffer += String(chunk)
      let index = workerBuffer.indexOf('\n')
      while (index >= 0) {
        const line = workerBuffer.slice(0, index)
        workerBuffer = workerBuffer.slice(index + 1)
        index = workerBuffer.indexOf('\n')
        if (!line.trim()) continue
        let message: WorkerMessage
        try {
          message = JSON.parse(line) as WorkerMessage
        } catch {
          continue
        }
        if (message.ready) {
          if (!opened) {
            opened = true
            resolve()
          }
        } else {
          settle(message)
        }
      }
    })
    worker = child
  })
  return workerReady
}

function fallback(script: string, args: string[], options: GateOptions): InternalResult {
  stats.fallback += 1
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? PKG_ROOT,
    encoding: 'utf8',
    env: options.env ? { ...process.env, ...options.env } : process.env,
    timeout: options.timeoutMs ?? 180_000,
  })
  return {
    ...toResult(result.status, String(result.stdout ?? ''), String(result.stderr ?? '')),
    exited: true,
  }
}

function sendRequest(
  script: string,
  args: string[],
  options: GateOptions,
): Promise<InternalResult> {
  const child = worker
  if (!child || !child.stdin || child.stdin.destroyed) {
    return Promise.resolve(fallback(script, args, options))
  }
  const id = (workerSeq += 1)
  return new Promise<InternalResult>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    const payload = JSON.stringify({
      id,
      script,
      args,
      cwd: options.cwd ?? PKG_ROOT,
      env: options.env,
    })
    child.stdin!.write(payload + '\n')
  })
}

/**
 * Run a scripts/check-*.mjs gate: exit status, stdout, stderr and the JSON report.
 *
 * @param script absolute path to the gate (use pkgPath('scripts', ...))
 * @param args argv after the script path
 * @param options cwd / env overrides; pass { cache: false } for any invocation that writes
 */
export async function runGate(
  script: string,
  args: string[] = [],
  options: GateOptions = {},
): Promise<GateResult> {
  stats.invoked += 1
  const cacheable = options.cache === true
  const key = cacheable
    ? JSON.stringify([script, args, options.cwd ?? PKG_ROOT, options.env ?? null])
    : null
  if (key) {
    const hit = memo.get(key)
    if (hit) {
      stats.cached += 1
      return { ...hit, json: hit.json === null ? null : structuredClone(hit.json) }
    }
  }
  let result: InternalResult
  if (spawnOnly.has(script)) {
    result = fallback(script, args, options)
  } else {
    try {
      await startWorker()
      result = await sendRequest(script, args, options)
      if (looksDeferred(result)) {
        spawnOnly.add(script)
        closeGateWorker()
        result = fallback(script, args, options)
      }
    } catch {
      result = fallback(script, args, options)
    }
  }
  if (key) {
    memo.set(key, {
      ...result,
      json: result.json === null ? null : structuredClone(result.json),
    })
  }
  const { exited: _ignored, ...publicResult } = result
  return publicResult
}

/** Stop the shared worker. Optional: it also exits on stdin EOF when the test file ends. */
export function closeGateWorker(): void {
  const child = worker
  worker = null
  workerReady = null
  pending.clear()
  if (!child) return
  try {
    child.stdin?.end()
    child.kill()
  } catch {
    /* already gone */
  }
}

/** Harness counters, to prove the fast path ran instead of silent spawn fallbacks. */
export function runGateStats(): { invoked: number; cached: number; fallback: number } {
  return { ...stats }
}
