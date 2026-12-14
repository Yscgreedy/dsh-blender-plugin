// 「停掉实例后进程树必须清」（#31 PR2）。
//
// virtual-gui 的进程树是 helper → 隐藏 Blender 两级：provider.stop() 关掉 helper 时
// Blender 随 job object 一起收走，但"收走了"以前只是**假定**——回执里没有任何字段
// 说过这件事，于是清理失败只能表现为"下次装目录被占用"。这里在 dispose 之后敲一次门：
// 派生出来的 pid 还在就是孤儿，给回执一个可核对的 verdict（clean / orphaned / unknown）。
//
// 三态而不是两态：判不了（没有 pid、EPERM 以外的不确定错误）必须报 unknown，
// 而不是把"没查到"写成 cp "clean"（AGENTS.md：skipped/degraded 不是 pass）。

/** 一个 pid 的存活判定：unknown = 这个平台/权限下判不了。 */
export type PidState = 'alive' | 'gone' | 'unknown'

export interface OrphanReport {
  pid: number | null
  /** 判定窗口结束时 pid 还在不在（unknown 时按未确认处理，恒为 false）。 */
  alive: boolean
  /** 仍在活的 pid；只有 pid 本身能确证，拿不到就不编。 */
  orphans: number[]
  /** 从停到确认清干净等了多久（ms）。 */
  waited_ms: number
  verdict: 'clean' | 'orphaned' | 'unknown'
  detail: string
}

const POLL_MS = 50
/** 等进程退出的窗口：kill 之后进程表刷新是毫秒级的事，再长就是泄漏。 */
export const ORPHAN_WAIT_MS = 1200

/**
 * pid 现在还在不在。
 *
 * Windows 上 Node 的 signal 0 是"能不能打开这个进程"：ESRCH = 不存在，EPERM = 存在但
 * 没权限（受保护进程）—— 后者按"活着"算，因为"杀不掉"和"已经没了"是两件相反的事。
 */
export function pidState(pid: unknown): PidState {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return 'unknown'
  if (n === process.pid) return 'alive'
  try {
    process.kill(n, 0)
    return 'alive'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ESRCH') return 'gone'
    if (code === 'EPERM') return 'alive'
    return 'unknown'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(timer)
  })
}

/**
 * 停完之后等这个 pid 退出（最多 timeoutMs），返回可核对的三态回执。
 *
 * 没有 pid（provider 没报）不是错误，也不是 clean：unknown + 一句人话，
 * 调用方据此在 stop 回执里说"这次没拿到可核对的 pid"。
 */
export async function awaitProcessGone(
  pid: unknown,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<OrphanReport> {
  const timeoutMs = Math.max(0, Number(opts.timeoutMs ?? ORPHAN_WAIT_MS) || 0)
  const pollMs = Math.max(1, Number(opts.pollMs ?? POLL_MS) || POLL_MS)
  const startedAt = Date.now()
  const state = pidState(pid)
  const target = Number(pid) > 0 ? Number(pid) : null
  if (state === 'unknown')
    return {
      pid: target,
      alive: false,
      orphans: [],
      waited_ms: 0,
      verdict: 'unknown',
      detail: target
        ? 'cannot tell whether pid ' + String(target) + ' is still alive on this platform'
        : 'the display provider reported no pid for this instance, so no process could be checked',
    }
  if (state === 'gone')
    return {
      pid: target,
      alive: false,
      orphans: [],
      waited_ms: 0,
      verdict: 'clean',
      detail: 'pid ' + String(target) + ' is already gone',
    }
  for (;;) {
    if (pidState(target) !== 'alive')
      return {
        pid: target,
        alive: false,
        orphans: [],
        waited_ms: Date.now() - startedAt,
        verdict: 'clean',
        detail: 'pid ' + String(target) + ' exited within the cleanup window',
      }
    if (Date.now() - startedAt >= timeoutMs) break
    await sleep(pollMs)
  }
  return {
    pid: target,
    alive: true,
    orphans: target ? [target] : [],
    waited_ms: Date.now() - startedAt,
    verdict: 'orphaned',
    detail:
      'pid ' +
      String(target) +
      ' is still alive ' +
      String(timeoutMs) +
      'ms after stop: the process is an orphan',
  }
}
