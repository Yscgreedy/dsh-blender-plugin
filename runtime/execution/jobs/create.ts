// 作业层装配（原 barrel 删除后的实体落点）：start/status/collect/wait/kill/list 共用一个 ctx。
import { createLedger } from '../ledger/index.js'
import type { JobRecord, JobsDeps } from './types.js'
import { jobArtifacts, jobDir, jobSnapshot, tailFile } from './snapshot.js'
import { jobCollect, jobList, jobStart, jobStatus, jobWait } from './api.js'
import type { JobsCtx } from './api.js'
import { jobKill } from './kill.js'

export function createJobsApi(E: JobsDeps) {
  const ledger = E.ledger || createLedger(E)
  const jobs = new Map<string, JobRecord>()
  const ctx: JobsCtx = { E, jobs, ledger }
  return {
    jobs,
    jobStart: (opts: Record<string, unknown> = {}) => jobStart(ctx, opts),
    jobSnapshot,
    jobStatus: (id: unknown) => jobStatus(ctx, id),
    jobCollect: (id: unknown, tail?: number) => jobCollect(ctx, id, tail),
    jobWait: (id: unknown, timeoutMs?: number) => jobWait(ctx, id, timeoutMs),
    jobKill: (id: unknown) => jobKill(ctx, id),
    jobList: () => jobList(ctx),
    jobDir,
    jobArtifacts,
    tailFile,
    ledger,
  }
}
