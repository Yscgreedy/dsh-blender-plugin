// Queue persistence: one JSON file, atomic replacement, corrupt-file quarantine.
import fs from 'node:fs'
import path from 'node:path'
import { CFG, IS_WIN } from '../../config.js'
import type { JobRecord, JobStore } from './types.js'

export function defaultQueueFile(): string {
  const override = process.env.DSH_QUEUE_STATE
  if (override) return override
  const workdir = IS_WIN ? CFG.workDirWin : CFG.workDirWsl
  return path.join(workdir, 'state', 'queue.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Keep persisted rows that still carry the fields the queue reads. */
function sanitizeRow(value: unknown): JobRecord | null {
  if (!isRecord(value)) return null
  const id = typeof value.id === 'string' ? value.id : ''
  const kind = value.kind === 'render' || value.kind === 'headless' ? value.kind : null
  const state = typeof value.state === 'string' ? value.state : ''
  if (!id || !kind || !state) return null
  return value as unknown as JobRecord
}

export interface JsonJobStoreOptions {
  /**
   * Coalescing window for async writes. `0` (default) writes on the next
   * macrotask: the hot path never blocks on a disk write, and a burst of
   * transitions still collapses into one file write.
   */
  debounceMs?: number
}

/**
 * One JSON file, written by a single async writer.
 *
 * #74: `save()` used to be a synchronous writeFileSync+renameSync on every
 * transition (and the queue deep-cloned every job first), which blocked the
 * event loop exactly when a job changed state — i.e. during the burst of
 * transitions at submit/finish. Writes are now atomic (unique tmp + rename),
 * asynchronous, and coalescing: while a write is in flight only the newest
 * payload is kept. `flushSync()` is the clean-shutdown door: it lands the latest
 * snapshot before returning, so a restart never loses the last transition.
 */
export class JsonJobStore implements JobStore {
  /** Newest serialized snapshot; retained so a flush that races a write can restore it. */
  private latest: string | null = null
  /** Snapshot not yet handed to the writer. */
  private pending: string | null = null
  private timer: NodeJS.Timeout | null = null
  /** Single flight async writer. */
  private chain: Promise<void> | null = null
  private writeSeq = 0
  /** Highest sequence number already made durable by a synchronous flush. */
  private flushSeq = 0
  private readonly debounceMs: number
  /** Last write failure; the queue's own filesystem errors are not fatal to the Gateway. */
  lastError: Error | null = null

  constructor(
    private readonly file: string = defaultQueueFile(),
    opts: JsonJobStoreOptions = {},
  ) {
    const n = Number(opts.debounceMs)
    this.debounceMs = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
  }

  load(): JobRecord[] {
    // Never read a file that is behind the in-memory truth: a caller that saved
    // and immediately loaded (unit tests, restart-in-place) must see its save.
    this.flushSync()
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (e) {
      if (isRecord(e) && (e as { code?: string }).code === 'ENOENT') return []
      throw e
    }
    try {
      const parsed = JSON.parse(raw)
      const rows = isRecord(parsed) && Array.isArray(parsed.jobs) ? parsed.jobs : null
      if (!rows) throw new Error('missing jobs array')
      return rows.map(sanitizeRow).filter((row): row is JobRecord => row !== null)
    } catch {
      // A truncated write must not stop the Gateway. Keep the damaged file for
      // inspection and start from an empty queue instead of guessing.
      try {
        fs.renameSync(this.file, this.file + '.corrupt-' + Date.now())
      } catch {
        /* quarantine is best effort */
      }
      return []
    }
  }

  save(jobs: JobRecord[]): void {
    // Compact JSON on purpose: one row carries up to 64 KiB of stdout, and the
    // pretty printer duplicated that payload for no reader. Formatting is not
    // part of the file contract (version + jobs array is).
    this.latest = JSON.stringify({ version: 1, jobs }) + '\n'
    this.pending = this.latest
    this.schedule()
  }

  /** Make the newest snapshot durable now; safe to call when nothing is pending. */
  flushSync(): void {
    this.cancelTimer()
    if (this.latest === null) return
    const pending = this.pending !== null || this.chain !== null
    this.pending = null
    if (pending) this.writeNowSync(this.latest)
  }

  /** Resolve once everything saved so far is on disk. */
  async flush(): Promise<void> {
    this.cancelTimer()
    for (;;) {
      if (this.chain) {
        await this.chain
        continue
      }
      if (this.pending !== null) {
        this.startWriter()
        continue
      }
      return
    }
  }

  private schedule(): void {
    if (this.timer !== null || this.chain !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.startWriter()
    }, this.debounceMs)
    this.timer.unref?.()
  }

  private cancelTimer(): void {
    if (this.timer === null) return
    clearTimeout(this.timer)
    this.timer = null
  }

  private startWriter(): void {
    if (this.chain) return
    this.chain = this.pump().finally(() => {
      this.chain = null
      // A save that landed while the writer was settling still gets written.
      if (this.pending !== null) this.startWriter()
    })
  }

  private async pump(): Promise<void> {
    while (this.pending !== null) {
      const body = this.pending
      this.pending = null
      try {
        await this.writeAtomically(body)
      } catch (e) {
        // The queue is a recovery ledger, not a transaction log: a failed write
        // must not take the Gateway down. Keep the error for diagnostics.
        this.lastError = e instanceof Error ? e : new Error(String(e))
      }
    }
  }

  private tmpPath(seq: number): string {
    return this.file + '.tmp-' + process.pid + '-' + seq
  }

  private async writeAtomically(body: string): Promise<void> {
    const seq = ++this.writeSeq
    const tmp = this.tmpPath(seq)
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
    await fs.promises.writeFile(tmp, body, 'utf8')
    if (this.flushSeq > seq) {
      // A synchronous flush already landed a newer snapshot; drop this one.
      await this.removeQuiet(tmp)
      return
    }
    await fs.promises.rename(tmp, this.file)
    // If a flush landed while this rename was in flight, the newest body wins.
    if (this.flushSeq > seq && this.latest !== null) this.writeNowSync(this.latest)
  }

  private writeNowSync(body: string): void {
    const seq = ++this.writeSeq
    this.flushSeq = seq
    const tmp = this.tmpPath(seq)
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(tmp, body, 'utf8')
    fs.renameSync(tmp, this.file)
  }

  private async removeQuiet(file: string): Promise<void> {
    try {
      await fs.promises.unlink(file)
    } catch {
      /* the tmp file is already gone */
    }
  }
}

/** In-memory store used by unit tests and by a queue that should not persist. */
export class MemoryJobStore implements JobStore {
  jobs: JobRecord[] = []
  saves = 0
  load(): JobRecord[] {
    return JSON.parse(JSON.stringify(this.jobs)) as JobRecord[]
  }
  save(jobs: JobRecord[]): void {
    this.saves += 1
    this.jobs = JSON.parse(JSON.stringify(jobs)) as JobRecord[]
  }
}
