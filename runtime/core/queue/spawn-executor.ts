// Default queue executor: spawn one fresh Blender process per job.
//
// The queue never executes job work in the Gateway process. This module only
// turns declarative parameters into Blender CLI arguments, captures the logs,
// and terminates the exact process tree on cancel or timeout.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { IS_WIN, IS_WSL, winToWsl } from '../../config.js'
import { BLENDER_EXE } from '../../paths.js'
import { isRecord } from '../../foundation/json.js'
import { availabilityFailure } from '../availability.js'
import type { AvailabilityFailure } from '../availability.js'
import { channelReceiptFor } from '../../execution/render-channels.js'
import {
  parseRenderConfigError,
  RenderConfigError,
  type RenderConfigFailure,
} from '../../execution/render-config.js'
import { parseRenderDeviceMarker } from '../../execution/render-device.js'
import { passReceiptFor } from '../../execution/render-passes.js'
import { buildJobArgs, ensureDir, workRoot } from './job-args.js'
import type { Prepared } from './job-args.js'
import type { JobExecutionResult, JobExecutor, JobHandle, JobRecord } from './types.js'

export interface SpawnExecutorOptions {
  blenderExe?: string
  now?: () => number
  tempRoot?: string
  spawnImpl?: typeof spawn
}

const MAX_LOG = 262144
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000

/**
 * T-2：headless 的临时入口 `<tempDir>/job.py` → 调用方源脚本的映射。
 *
 * buildJobArgs 会把 prelude 与用户脚本合成一个 job.py 放到临时目录里执行，于是 traceback
 * 里出现的行号指的是那份临时副本（内联 script 更是只有在临时文件里才存在）。这里把两个路径
 * 都记下来，让 wait/collect 的回执能说清"traceback 指向哪里"。只有 headless 且确实给了
 * script_file（有源文件可映射）、临时入口真的写出来了时才返回。
 */
function scriptMapFor(
  job: JobRecord,
  tempDir: string | null,
): { temp_path: string; source_path: string } | null {
  if (job.kind !== 'headless' || !tempDir) return null
  // 调用方给的原始值（相对路径原样保留：这里只做溯源，不替调用方猜基准目录）。
  const source = String(job.params.script_file || '').trim()
  if (!source) return null
  const tempPath = path.join(tempDir, 'job.py')
  try {
    if (!fs.statSync(tempPath).isFile()) return null
  } catch {
    return null
  }
  return { temp_path: tempPath, source_path: source }
}

function prepare(job: JobRecord, spawnOptions: SpawnExecutorOptions): Prepared {
  const tempRoot = spawnOptions.tempRoot || path.join(workRoot(), 'tmp')
  ensureDir(tempRoot)
  const tempDir = fs.mkdtempSync(path.join(tempRoot, 'dsh-job-'))
  try {
    const built = buildJobArgs(job, tempDir)
    return { ...built, tempDir }
  } catch (e) {
    // 入参校验失败（render_config_invalid）发生在写临时脚本之前：别留下半个作业目录。
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch {
      /* best effort, same as finish() */
    }
    throw e
  }
}

function prepareFailure(
  e: unknown,
  blenderExe: string | null,
  code:
    'blender_exe_missing' | 'job_prepare_failed' | 'render_config_invalid' = 'blender_exe_missing',
): JobExecutionResult {
  const reason = e instanceof Error ? e.message : String(e)
  // input_missing 的 tried / bases 是"到底按哪些根找过"的唯一证据，不能在这里丢掉。
  const rawEvidence = (e as { evidence?: unknown } | null | undefined)?.evidence
  const detail = isRecord(rawEvidence) ? rawEvidence : {}
  const evidence = Object.keys(detail).length ? { blenderExe, ...detail } : { blenderExe }
  // issue #19：render 入参在起进程之前就被拒（不存在"半套参数出图"），失败字段进 evidence。
  if (code === 'render_config_invalid')
    return {
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: reason,
      error: {
        ok: false,
        code,
        stage: 'render',
        root_cause: 'Render parameters were rejected before Blender started: ' + reason,
        fix: 'Fix the reported field (engine / resolution / samples / device / compute_device_type / format / output / camera), then resubmit.',
        fallback: { kind: 'unavailable', summary: 'fix the reported render field and resubmit' },
        evidence,
      },
    }
  if (code === 'job_prepare_failed')
    return {
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: reason,
      error: {
        ok: false,
        code,
        stage: 'spawn',
        root_cause: 'Could not prepare the Blender job: ' + reason,
        fix: 'Fix the reported cause (preload module name, args/env type), then resubmit.',
        fallback: { kind: 'unavailable', summary: 'fix the job parameters and resubmit' },
        evidence,
      },
    }
  return {
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: reason,
    error: {
      ok: false,
      code,
      stage: 'spawn',
      root_cause: 'Could not start Blender: ' + reason,
      fix: 'Set DSH_BLENDER_EXE or write dsh-blender.config.json with blenderExe.',
      fallback: { kind: 'unavailable', summary: 'install Blender or set DSH_BLENDER_EXE' },
      evidence: { blenderExe },
    },
  }
}

/** A receipt may select one real, direct child of this render's reserved pass root. */
function ownedPassCapture(outdir: string, rawSummary: string): string | null {
  const name = 'passes-manifest.json'
  const summary = IS_WSL ? winToWsl(rawSummary) : rawSummary
  if (!path.isAbsolute(summary) || path.basename(summary) !== name) return null
  const capture = path.dirname(summary)
  const id = path.basename(capture)
  if (!/^capture-[a-z0-9_]+$/.test(id)) return null
  try {
    const base = path.join(fs.realpathSync(outdir), 'passes')
    const parent = path.dirname(capture)
    if (path.relative(base, parent) && path.relative(path.resolve(outdir, 'passes'), parent))
      return null
    const owned = path.join(base, id)
    // Only touch paths formed beneath the known output root, never follow a link
    // in the reserved subtree, and require the completion summary to exist.
    if (!fs.lstatSync(base).isDirectory() || !fs.lstatSync(owned).isDirectory()) return null
    return fs.lstatSync(path.join(owned, name)).isFile() ? owned : null
  } catch {
    return null
  }
}

function artifactsIn(
  outdir: string | null,
  since: number,
  renderPasses?: { summary?: string },
): string[] {
  if (!outdir) return []
  const passRoot = renderPasses ? path.resolve(outdir, 'passes') : null
  const capture = renderPasses?.summary ? ownedPassCapture(outdir, renderPasses.summary) : null
  const found: string[] = []
  const walk = (dir: string, depth: number, scoped = false): void => {
    if (depth > 4 || found.length >= 100) return
    let entries: fs.Dirent[]
    try {
      if (scoped && path.relative(dir, fs.realpathSync(dir))) return
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= 100) return
      const full = path.join(dir, entry.name)
      // Skip the reserved tree before walking any of its entries. Other jobs'
      // files, the mutable latest index and legacy files are never candidates.
      if (depth === 0 && passRoot && !path.relative(passRoot, full)) {
        if (capture) walk(capture, depth + 2, true)
      } else if (entry.isDirectory()) {
        // Finalized capture files are flat; raw/ and other diagnostics stay on disk.
        if (!scoped) walk(full, depth + 1)
      } else {
        try {
          const stat = scoped ? fs.lstatSync(full) : fs.statSync(full)
          // The fresh owned directory already establishes provenance; a
          // coarse filesystem timestamp should not hide its current files.
          if (scoped ? stat.isFile() : stat.mtimeMs >= since) found.push(full)
        } catch {
          /* a file may disappear while collecting */
        }
      }
    }
  }
  walk(outdir, 0)
  return found
}

function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  if (IS_WIN) {
    try {
      spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    } catch {
      child.kill('SIGKILL')
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already exited */
    }
  }
}

function spawnBlender(opts: SpawnExecutorOptions, prepared: Prepared, jobId: string): ChildProcess {
  return (opts.spawnImpl || spawn)(opts.blenderExe || (BLENDER_EXE as string), prepared.args, {
    env: { ...process.env, ...prepared.env, DSH_JOB_ID: jobId },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: !IS_WIN,
  })
}

function captureLogs(child: ChildProcess): { stdout: string; stderr: string } {
  const logs = { stdout: '', stderr: '' }
  child.stdout?.on('data', (buf: Buffer) => {
    logs.stdout = (logs.stdout + buf.toString('utf8')).slice(-MAX_LOG)
  })
  child.stderr?.on('data', (buf: Buffer) => {
    logs.stderr = (logs.stderr + buf.toString('utf8')).slice(-MAX_LOG)
  })
  return logs
}

function armTimeout(child: ChildProcess, timeoutMs: number, onTimeout: () => void): NodeJS.Timeout {
  const timer = setTimeout(
    () => {
      onTimeout()
      killTree(child)
    },
    Math.max(1000, timeoutMs),
  )
  timer.unref?.()
  return timer
}

/**
 * issue #19：前置渲染参数脚本的结构化失败（DSH_RENDER_ERROR）。
 *
 * 不能只看退出码：Blender 对 --python-expr 的 Python 异常历史上仍可能 exit=0，
 * 队列按 "process exited 0" 记 completed。标记优先，且保留结构化 failures；
 * root_cause 只做一句摘要，完整列表在 evidence.failures。
 */
function renderConfigFailure(
  failure: RenderConfigFailure,
  exitCode: number | null,
): AvailabilityFailure {
  const first = failure.failures[0]
  const summary = first ? failure.field + ': ' + first.message.slice(0, 200) : failure.code
  return availabilityFailure({
    stage: 'render',
    code: failure.code,
    rootCause: 'Render parameters could not be applied — ' + summary,
    fix:
      'Fix the reported field (' +
      failure.field +
      ') and resubmit; the structured failures are in evidence.failures and the job stdout.',
    fallback: { kind: 'unavailable', summary: 'inspect the DSH_RENDER_ERROR receipt and resubmit' },
    evidence: { field: failure.field, failures: failure.failures, exitCode },
  })
}

function parseHeadless(text: string): unknown {
  const matches = text.match(/^HEADLESS (\{.*\})$/gm)
  if (!matches || matches.length === 0) return undefined
  const last = matches[matches.length - 1].slice('HEADLESS '.length)
  try {
    return JSON.parse(last)
  } catch {
    return undefined
  }
}

function foldJobMarkers(job: JobRecord, stdout: string) {
  const render = channelReceiptFor(job.params, stdout)
  // C-9：headless 的前导也打 DSH_RENDER（设备枚举结果），与 render 同一解析器。
  const device = parseRenderDeviceMarker(stdout)
  // issue #19：前置参数失败的标记优先于退出码；超时仍然是最具体的失败。
  const configFailure = job.kind === 'render' ? parseRenderConfigError(stdout) : null
  const headless = job.kind === 'headless' ? parseHeadless(stdout) : null
  const receipt: Record<string, unknown> | undefined =
    job.kind === 'headless'
      ? headless === null && device === null
        ? undefined
        : {
            ...((headless as Record<string, unknown> | null) || {}),
            ...(device ? { applied: device } : {}),
          }
      : render || device
        ? { ...(render || {}), ...(device ? { applied: device } : {}) }
        : undefined
  // issue #15：passes 回执**嵌成对象**（parsed.passes），绝不摊平 ——
  // channelReceiptFor 的 verdict/evidence/repro 已经平铺在 parsed 上，摊平 pass 回执
  // 会撞键；presenter 的 formatPasses 读的正是 parsed.passes 这一格。
  // 没请求 passes 时 passReceiptFor 返回 null：parsed 连键都不多一个（旧作业不变）。
  const passes = job.kind === 'render' ? passReceiptFor(job.params, stdout) : null
  const parsed = passes === null ? receipt : { ...(receipt || {}), passes }
  const renderPasses =
    job.kind === 'render'
      ? { summary: passes?.evidence.passes_receipt === 'present' ? passes.summary : undefined }
      : undefined
  return { parsed, configFailure, renderPasses }
}

export class SpawnJobExecutor implements JobExecutor {
  private readonly opts: SpawnExecutorOptions
  constructor(opts: SpawnExecutorOptions = {}) {
    this.opts = opts
  }

  start(job: JobRecord): JobHandle {
    let prepared: Prepared
    try {
      prepared = prepare(job, this.opts)
    } catch (e) {
      const code = e instanceof RenderConfigError ? 'render_config_invalid' : 'job_prepare_failed'
      return {
        pid: null,
        cancel: () => {},
        done: Promise.resolve(prepareFailure(e, this.opts.blenderExe || BLENDER_EXE, code)),
      }
    }
    // 临时入口在 prepare 里刚写好：趁 tempDir 还在，把映射固定下来（finish 会删目录）。
    const scriptMap = scriptMapFor(job, prepared.tempDir)
    let child: ChildProcess
    try {
      child = spawnBlender(this.opts, prepared, job.id)
    } catch (e) {
      return {
        pid: null,
        cancel: () => {},
        done: Promise.resolve(prepareFailure(e, this.opts.blenderExe || BLENDER_EXE)),
      }
    }
    const started = (this.opts.now || Date.now)()
    const logs = captureLogs(child)
    let timedOut = false
    const timeoutMs = Number(job.params.timeout_ms) || DEFAULT_TIMEOUT_MS
    const timer = armTimeout(child, timeoutMs, () => {
      timedOut = true
    })
    const done = new Promise<JobExecutionResult>((resolve) => {
      let settled = false
      const finish = (exitCode: number | null, signal: string | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (prepared.tempDir) {
          try {
            fs.rmSync(prepared.tempDir, { recursive: true, force: true })
          } catch {
            /* temp cleanup is best effort */
          }
        }
        const { parsed, configFailure, renderPasses } = foldJobMarkers(job, logs.stdout)
        resolve({
          exitCode,
          signal,
          stdout: logs.stdout,
          stderr: logs.stderr,
          ...(job.kind === 'render'
            ? { artifacts: artifactsIn(prepared.outdir, started, renderPasses) }
            : {
                artifacts: [],
                observedOutputs:
                  exitCode === 0 && !signal && !timedOut
                    ? artifactsIn(prepared.outdir, started)
                    : [],
              }),
          ...(parsed === undefined ? {} : { parsed }),
          provenance: {
            args: prepared.argsTail,
            env: Object.keys(prepared.env).sort(),
            env_keys: prepared.envKeys,
            preloads: prepared.preloads,
            bootstrap: prepared.bootstrap,
            // T-2：additive，只有 headless + 临时脚本时出现。
            ...(scriptMap ? { script_map: scriptMap } : {}),
          },
          ...(timedOut
            ? {
                error: {
                  ok: false,
                  code: 'job_timeout',
                  stage: 'render' as const,
                  root_cause: 'The job exceeded its timeout.',
                  fix: 'Raise timeout_ms or reduce the workload, then resubmit.',
                  fallback: {
                    kind: 'unavailable' as const,
                    summary: 'resubmit with a larger timeout',
                  },
                  evidence: { timeoutMs },
                },
              }
            : configFailure
              ? { error: renderConfigFailure(configFailure, exitCode) }
              : {}),
        })
      }
      child.once('error', (e) => {
        clearTimeout(timer)
        settled = true
        resolve(prepareFailure(e, this.opts.blenderExe || BLENDER_EXE))
      })
      child.once('close', (code, signal) => finish(code, signal ? String(signal) : null))
    })
    return { pid: child.pid ?? null, cancel: () => killTree(child), done }
  }
}
