import { describe, expect, it } from 'vitest'
import {
  canManageJob,
  jobOwnerFromCaller,
  jobPermissionFailure,
} from '../../../runtime/core/sessions/job-owner.js'
import type { CallerIdentity } from '../../../runtime/core/sessions/types.js'

const caller = (over: Partial<CallerIdentity> = {}): CallerIdentity => ({
  hostId: 'host-a',
  dshSessionId: 'dsh-1',
  agentId: 'agent-main',
  role: 'main',
  ...over,
})

const owner = (over: Partial<CallerIdentity> = {}) => jobOwnerFromCaller(caller(over))

describe('3.1 job ownership', () => {
  it('records the submitting agent and parent', () => {
    const record = owner({
      agentId: 'agent-sub',
      parentAgentId: 'agent-main',
      role: 'subagent',
    })
    expect(record).toEqual({
      hostId: 'host-a',
      dshSessionId: 'dsh-1',
      agentId: 'agent-sub',
      parentAgentId: 'agent-main',
    })
  })

  it('allows the owner, its parent and the main agent of the same DSH session', () => {
    const record = owner({ agentId: 'agent-sub', parentAgentId: 'agent-main', role: 'subagent' })
    expect(canManageJob(caller({ agentId: 'agent-sub' }), record)).toEqual({
      allowed: true,
      reason: 'owner',
    })
    expect(canManageJob(caller({ agentId: 'agent-main' }), record)).toEqual({
      allowed: true,
      reason: 'parent',
    })
    expect(canManageJob(caller({ agentId: 'agent-lead', role: 'main' }), record)).toEqual({
      allowed: true,
      reason: 'main',
    })
  })

  it('rejects another agent of the same session and every other DSH session', () => {
    const record = owner({ agentId: 'agent-sub', parentAgentId: 'agent-main', role: 'subagent' })
    const peer = canManageJob(caller({ agentId: 'agent-peer', role: 'subagent' }), record)
    expect(peer).toEqual({ allowed: false, reason: 'not_owner' })
    expect(jobPermissionFailure(peer, 'cancel')).toContain('owning agent')
    const foreign = canManageJob(
      caller({ dshSessionId: 'dsh-2', agentId: 'agent-foreign', role: 'main' }),
      record,
    )
    expect(foreign).toEqual({ allowed: false, reason: 'other_session' })
    expect(jobPermissionFailure(foreign, 'collect')).toContain('DSH session')
    expect(jobPermissionFailure(peer, 'status')).toContain('status')
  })

  // 调用者收敛：canManageJob 只接受**已解析**的调用方；caller === null 在路由层就被拒（fail-closed），
  // 永远不会走到这里。这条用例钉住兜底语义：退化身份（空 host/session/agent）拿不到管理权。
  it('denies a degenerate caller (empty host/session/agent) any management', () => {
    const record = owner({ agentId: 'agent-sub', parentAgentId: 'agent-main', role: 'subagent' })
    const blank: CallerIdentity = { hostId: '', dshSessionId: '', agentId: '' }
    const decision = canManageJob(blank, record)
    expect(decision).toEqual({ allowed: false, reason: 'other_session' })
    expect(jobPermissionFailure(decision, 'cancel')).toContain('DSH session')
  })

  it('C-8: a subagent has its own dshSessionId — the parent agent can still collect', () => {
    // 真机形态：子代理的 dshSessionId 与父不同（DSH 给每个子代理独立会话）。
    const record = owner({
      dshSessionId: 'dsh-sub',
      agentId: 'agent-sub',
      parentAgentId: 'agent-main',
      role: 'subagent',
    })
    expect(
      canManageJob(
        caller({ dshSessionId: 'dsh-main', agentId: 'agent-main', role: 'main' }),
        record,
      ),
    ).toEqual({ allowed: true, reason: 'parent' })
    // 同一父下的兄弟子代理仍然不行
    expect(
      canManageJob(
        caller({ dshSessionId: 'dsh-sib', agentId: 'agent-sibling', role: 'subagent' }),
        record,
      ),
    ).toEqual({ allowed: false, reason: 'other_session' })
    // 另一个会话的 main 也不行
    expect(
      canManageJob(
        caller({ dshSessionId: 'dsh-other', agentId: 'agent-foreign', role: 'main' }),
        record,
      ),
    ).toEqual({ allowed: false, reason: 'other_session' })
  })
})
