// 按 Workspace / Session 目录与主子分文件落盘的 Trace 写入器（#79）。
//
// 布局：<sessionDir>/{meta.json, main.jsonl, sub_<agent_id>.jsonl, events.jsonl}
// 特性：文件名不含日期前缀（时间记在记录内 ts）、独立异步串行队列、满 8 MiB 滚动为 .1.jsonl、fail-open。

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { TRACE_MAX_FILE_BYTES } from './trace.js'

export interface SessionMetaInput {
  rootSessionId: string
  workspace: string | null
  agents: string[]
  level: string
}

export interface TraceBlobRef {
  field: string
  content: string
  ext: string
}

export interface TraceWriteTarget {
  sessionDir: string
  fileName: string
  meta?: SessionMetaInput
  blobs?: TraceBlobRef[]
}

export interface TraceDirectoryWriter {
  writeRecord(target: TraceWriteTarget, entry: Record<string, unknown>): Promise<void>
  flush(): Promise<void>
}

interface MetaState {
  startedAt: string
  sig: string
  agents: Set<string>
}

interface WriterState {
  maxFileBytes: number
  blobSeqByDir: Map<string, number>
  queues: Map<string, Promise<void>>
  metaQueues: Map<string, Promise<void>>
  fileSizes: Map<string, number>
  readyDirs: Set<string>
  metaStates: Map<string, MetaState>
}

async function ensureDir(state: WriterState, dir: string): Promise<void> {
  if (state.readyDirs.has(dir)) return
  await fs.mkdir(dir, { recursive: true })
  state.readyDirs.add(dir)
}

async function sizeOf(state: WriterState, file: string): Promise<number> {
  const known = state.fileSizes.get(file)
  if (known !== undefined) return known
  try {
    const st = await fs.stat(file)
    state.fileSizes.set(file, st.size)
    return st.size
  } catch {
    state.fileSizes.set(file, 0)
    return 0
  }
}

async function rotateFile(state: WriterState, file: string): Promise<void> {
  const rotated = file.replace(/\.jsonl$/, '.1.jsonl')
  await fs.rm(rotated, { force: true })
  await fs.rename(file, rotated)
  state.fileSizes.set(file, 0)
}

function syncMeta(
  state: WriterState,
  sessionDir: string,
  meta: SessionMetaInput | undefined,
  ts: string,
): Promise<void> {
  if (!meta) return Promise.resolve()
  const prevQueue = state.metaQueues.get(sessionDir) || Promise.resolve()
  const nextQueue = prevQueue
    .then(async () => {
      const prev = state.metaStates.get(sessionDir)
      const agents = new Set(prev ? prev.agents : [])
      for (const a of meta.agents) agents.add(a)
      const agentList = [...agents]
      const sig = `${meta.workspace || ''}|${meta.level}|${agentList.join(',')}`
      if (prev && prev.sig === sig) return
      const startedAt = prev ? prev.startedAt : ts
      state.metaStates.set(sessionDir, { startedAt, sig, agents })
      const payload = {
        schema: 2,
        root_session: meta.rootSessionId,
        workspace: meta.workspace,
        level: meta.level,
        agents: agentList,
        started_at: startedAt,
        updated_at: ts,
      }
      const metaFile = path.join(sessionDir, 'meta.json')
      const tmp = path.join(sessionDir, `.meta.tmp-${process.pid}`)
      await fs.writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
      await fs.rename(tmp, metaFile)
    })
    .catch(() => {
      /* fail-open */
    })
  state.metaQueues.set(sessionDir, nextQueue)
  return nextQueue
}

async function nextBlobSeq(state: WriterState, blobsDir: string): Promise<number> {
  let cur = state.blobSeqByDir.get(blobsDir)
  if (cur === undefined) {
    cur = 0
    try {
      for (const name of await fs.readdir(blobsDir)) {
        const m = /^(\d+)_/.exec(name)
        if (m) cur = Math.max(cur, Number(m[1]))
      }
    } catch {
      /* new dir */
    }
  }
  const next = cur + 1
  state.blobSeqByDir.set(blobsDir, next)
  return next
}

async function externalizeBlobs(
  state: WriterState,
  target: TraceWriteTarget,
  entry: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!target.blobs || !target.blobs.length) return entry
  const blobsDir = path.join(target.sessionDir, 'blobs')
  await ensureDir(state, blobsDir)
  const out = { ...entry }
  for (const b of target.blobs) {
    const seq = String(await nextBlobSeq(state, blobsDir)).padStart(6, '0')
    const name = `${seq}_${b.field}.${b.ext}`
    const full = path.join(blobsDir, name)
    try {
      await fs.writeFile(full, b.content, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      state.readyDirs.delete(blobsDir)
      await ensureDir(state, blobsDir)
      await fs.writeFile(full, b.content, 'utf8')
    }
    const sha256 = crypto.createHash('sha256').update(b.content, 'utf8').digest('hex').slice(0, 16)
    out[b.field] = {
      blob: `blobs/${name}`,
      bytes: Buffer.byteLength(b.content, 'utf8'),
      sha256,
    }
  }
  return out
}

async function appendEntry(
  state: WriterState,
  target: TraceWriteTarget,
  entry: Record<string, unknown>,
): Promise<void> {
  await ensureDir(state, target.sessionDir)
  const persisted = await externalizeBlobs(state, target, entry)
  const file = path.join(target.sessionDir, target.fileName)
  const line = JSON.stringify(persisted) + '\n'
  const bytes = Buffer.byteLength(line, 'utf8')
  let size = await sizeOf(state, file)
  if (size > 0 && size + bytes > state.maxFileBytes) {
    try {
      await rotateFile(state, file)
      size = 0
    } catch {
      /* fail-open */
    }
  }
  try {
    await fs.appendFile(file, line, 'utf8')
    state.fileSizes.set(file, size + bytes)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    state.readyDirs.delete(target.sessionDir)
    await ensureDir(state, target.sessionDir)
    await fs.appendFile(file, line, 'utf8')
    state.fileSizes.set(file, bytes)
  }
  const ts = typeof entry.ts === 'string' && entry.ts ? entry.ts : new Date().toISOString()
  await syncMeta(state, target.sessionDir, target.meta, ts)
}

export function createTraceDirectoryWriter(
  opts: { maxFileBytes?: number } = {},
): TraceDirectoryWriter {
  const maxFileBytes =
    Number.isFinite(opts.maxFileBytes) && Number(opts.maxFileBytes) > 0
      ? Math.floor(Number(opts.maxFileBytes))
      : TRACE_MAX_FILE_BYTES
  const state: WriterState = {
    maxFileBytes,
    blobSeqByDir: new Map<string, number>(),
    queues: new Map<string, Promise<void>>(),
    metaQueues: new Map<string, Promise<void>>(),
    fileSizes: new Map<string, number>(),
    readyDirs: new Set<string>(),
    metaStates: new Map<string, MetaState>(),
  }
  return {
    writeRecord(target: TraceWriteTarget, entry: Record<string, unknown>): Promise<void> {
      const key = path.join(target.sessionDir, target.fileName)
      const prev = state.queues.get(key) || Promise.resolve()
      const next = prev
        .then(() => appendEntry(state, target, entry))
        .catch(() => {
          /* fail-open: trace write failures must never disrupt live calls */
        })
      state.queues.set(key, next)
      return next
    },
    async flush(): Promise<void> {
      await Promise.all([...state.queues.values(), ...state.metaQueues.values()])
    },
  }
}
