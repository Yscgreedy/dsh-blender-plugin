// 队列侧的池名额来源（#31 PR2）。
//
// 从 manager.ts 拆出来守 600 行预算，也是为了让「名额从哪来」这件事只有一个出口：
// virtual-gui 池的上限与 headless 池的上限都来自配置文件
// features.maxVirtualGuiInstances / features.maxHeadlessWorkers（解析在
// runtime/core/sessions/pool-quota.ts，那边是唯一的解析点）。
// 队列不认识会话注册表，所以 virtual-gui 的**占用**仍由 reservedGpu() 注入。
import { readPoolQuotaLimits } from '../sessions/pool-quota.js'
import type { SnapshotPoolLimits } from './scheduler.js'

export function defaultPoolLimits(): SnapshotPoolLimits {
  const limits = readPoolQuotaLimits()
  return { virtualGui: limits.virtualGui, headless: limits.headless }
}
