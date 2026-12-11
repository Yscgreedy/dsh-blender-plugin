// Session 树归属解析器（#79）：把主 Session 与其子代理（含孤立子代理的多种反查线索）
// 收敛到同一个 rootSessionId 与 workspace，并决定各自落盘文件名（main.jsonl / sub_<agent>.jsonl）。

import type { SessionRegistry } from '../core/sessions/registry.js'
import { normalizeWorkspaceKey } from '../core/sessions/trace-policy.js'
import type { CallerIdentity } from '../core/sessions/types.js'
import { sanitizeSessionId } from './trace.js'

export interface SessionTreeResolution {
  rootSessionId: string
  workspace: string | null
  orphan: boolean
  fileName: string
  agents: string[]
}

export interface SessionTreeTracker {
  resolve(caller: CallerIdentity, registry?: SessionRegistry | null): SessionTreeResolution
  workspaceForSession(dshSessionId: string): string | null
  rootSessionFor(dshSessionId: string): string
  agentsForRoot(rootSessionId: string): string[]
}

interface TreeMaps {
  agentToRoot: Map<string, string>
  sessionToRoot: Map<string, string>
  rootWorkspaces: Map<string, string>
  rootAgents: Map<string, Set<string>>
}

function agentKey(hostId: string, agentId: string): string {
  return `${String(hostId || '')}|${String(agentId || '')}`
}

function registerAgent(maps: TreeMaps, rootSessionId: string, caller: CallerIdentity): string[] {
  let set = maps.rootAgents.get(rootSessionId)
  if (!set) {
    set = new Set<string>()
    maps.rootAgents.set(rootSessionId, set)
  }
  set.add(`${caller.agentId}(${caller.role === 'main' ? 'main' : 'subagent'})`)
  return [...set]
}

function resolveSubagentRoot(
  maps: TreeMaps,
  caller: CallerIdentity,
  registry?: SessionRegistry | null,
): { rootSessionId: string; orphan: boolean } {
  if (caller.parentSessionId) {
    return {
      rootSessionId: maps.sessionToRoot.get(caller.parentSessionId) || caller.parentSessionId,
      orphan: false,
    }
  }
  if (caller.parentAgentId) {
    const mapped = maps.agentToRoot.get(agentKey(caller.hostId, caller.parentAgentId))
    if (mapped) return { rootSessionId: mapped, orphan: false }
  }
  if (registry && typeof registry.findGrantorSessionId === 'function') {
    const grantor = registry.findGrantorSessionId(caller)
    if (grantor) {
      return { rootSessionId: maps.sessionToRoot.get(grantor) || grantor, orphan: false }
    }
  }
  return { rootSessionId: caller.dshSessionId, orphan: true }
}

function resolveRoot(
  maps: TreeMaps,
  caller: CallerIdentity,
  registry?: SessionRegistry | null,
): { rootSessionId: string; orphan: boolean } {
  if (caller.rootSessionId) {
    maps.sessionToRoot.set(caller.dshSessionId, caller.rootSessionId)
    maps.agentToRoot.set(agentKey(caller.hostId, caller.agentId), caller.rootSessionId)
    return { rootSessionId: caller.rootSessionId, orphan: false }
  }
  if (caller.role === 'main') {
    const root = caller.dshSessionId
    maps.sessionToRoot.set(caller.dshSessionId, root)
    maps.agentToRoot.set(agentKey(caller.hostId, caller.agentId), root)
    return { rootSessionId: root, orphan: false }
  }
  const sub = resolveSubagentRoot(maps, caller, registry)
  if (!sub.orphan) {
    maps.sessionToRoot.set(caller.dshSessionId, sub.rootSessionId)
    maps.agentToRoot.set(agentKey(caller.hostId, caller.agentId), sub.rootSessionId)
  }
  return sub
}

export function createSessionTreeTracker(): SessionTreeTracker {
  const maps: TreeMaps = {
    agentToRoot: new Map<string, string>(),
    sessionToRoot: new Map<string, string>(),
    rootWorkspaces: new Map<string, string>(),
    rootAgents: new Map<string, Set<string>>(),
  }
  return {
    resolve(caller: CallerIdentity, registry?: SessionRegistry | null): SessionTreeResolution {
      const { rootSessionId, orphan } = resolveRoot(maps, caller, registry)
      const ws = caller.workspace ? normalizeWorkspaceKey(caller.workspace) : ''
      if (ws) maps.rootWorkspaces.set(rootSessionId, ws)
      const workspace = ws || maps.rootWorkspaces.get(rootSessionId) || null
      const fileName =
        caller.role === 'main' ? 'main.jsonl' : `sub_${sanitizeSessionId(caller.agentId)}.jsonl`
      const agents = registerAgent(maps, rootSessionId, caller)
      return { rootSessionId, workspace, orphan, fileName, agents }
    },
    workspaceForSession(dshSessionId: string): string | null {
      const root = maps.sessionToRoot.get(dshSessionId) || dshSessionId
      return maps.rootWorkspaces.get(root) || null
    },
    rootSessionFor(dshSessionId: string): string {
      return maps.sessionToRoot.get(dshSessionId) || dshSessionId
    },
    agentsForRoot(rootSessionId: string): string[] {
      const set = maps.rootAgents.get(rootSessionId)
      return set ? [...set] : []
    },
  }
}
