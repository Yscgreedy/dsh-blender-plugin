// 会话 / 子代理生命周期事件发射器（#88）。
//
// 过去 events.jsonl 只由 job_transition 与 addon 事件**懒创建**：一个没有后台作业的
// 会话（Case 08）目录里就只有 meta.json / main.jsonl / sub_*.jsonl。这里把「会话第一次
// 出现」和「第一次看到某个子代理」本身变成事件，于是 diagnostic / full 档位下会话初始化
// 就建好目录、meta.json 与 events.jsonl，目录结构与 `scripts/trace-summary.mjs` 的
// kind=event 口径都与有没有 job 无关。

import { sanitizeSessionId } from './trace.js'
import type { TraceDispatchTarget } from './trace.js'
import { buildLifecycleEvent } from './trace-v2.js'
import type { TraceWriteTarget } from './trace-writer.js'

export interface SessionEventDispatch {
  /**
   * 幂等：同一目录只写一次 session_open，同一 agent 只登记一次。
   * 写失败由调用方的写入器 fail-open，绝不打断正在进行的调用。
   */
  note(target: TraceDispatchTarget): void
}

export interface SessionEventDeps {
  write: (target: TraceWriteTarget, entry: Record<string, unknown>) => Promise<void>
}

interface EventState {
  opened: boolean
  agents: Set<string>
}

/** 一个会话的落盘目录 —— 与调用写入器（recordTo）逐字同一条规则。 */
export function traceSessionDir(target: TraceDispatchTarget): string {
  return (
    target.policy.sessionDir || `${target.policy.dir}/${sanitizeSessionId(target.rootSessionId)}`
  )
}

export function createSessionEventDispatch(deps: SessionEventDeps): SessionEventDispatch {
  const states = new Map<string, EventState>()
  return {
    note(target) {
      const level = target.policy.level
      // metrics 档只要调用指标：不建生命周期目录，也不写事件。errorsOnly 只过滤调用记录，
      // 建链事件仍落盘 —— 否则「目录里有 events.jsonl」又会变成看人下菜的可选项。
      if (level !== 'diagnostic' && level !== 'full') return
      const sessionDir = traceSessionDir(target)
      let state = states.get(sessionDir)
      if (!state) {
        state = { opened: false, agents: new Set<string>() }
        states.set(sessionDir, state)
      }
      const entries: Record<string, unknown>[] = []
      const rootSessionId = target.rootSessionId
      const workspace = target.workspace
      if (!state.opened) {
        state.opened = true
        for (const agent of target.agents) state.agents.add(agent)
        entries.push(
          buildLifecycleEvent({
            rootSessionId,
            workspace,
            event: 'session_open',
            detail: { agents: [...target.agents], level },
          }),
        )
      } else {
        for (const agent of target.agents) {
          if (state.agents.has(agent)) continue
          state.agents.add(agent)
          entries.push(
            buildLifecycleEvent({
              rootSessionId,
              workspace,
              event: 'subagent_registered',
              detail: { agent },
            }),
          )
        }
      }
      if (!entries.length) return
      // meta.json 与 events.jsonl 一起落盘：会话初始化即可见完整目录结构。
      const meta = {
        rootSessionId,
        workspace,
        agents: target.agents,
        level,
      }
      for (const entry of entries) {
        void deps.write({ sessionDir, fileName: 'events.jsonl', meta }, entry).catch(() => {
          /* fail-open */
        })
      }
    },
  }
}
