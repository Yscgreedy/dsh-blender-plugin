/** 模型工具面：7 个统一 target 模型工具，从统一的 ToolSpec 注册表投影到 DSH 宿主。 */
import { isRecord } from '../contracts/dynamic.js'
import { vTool } from '../contracts/tool.js'
import { callerFromExec } from '../host/exec-context.js'
import type { HostContext } from '../host/context.js'
import { renderOne } from '../ui/cards.js'
import { legacyToolHint } from './migration.js'
import { ALL_TOOL_SPECS } from './registry.js'
import { executeReload } from './session/reload.js'
import { invokeToolSpec, toDshParameters } from './spec.js'

export function registerTools(ctx: HostContext, port: number): void {
  // 会话 → 算子 → 执行 → 观察 → 作业 → 只读检查（v2.6.2 顺序）
  for (const spec of ALL_TOOL_SPECS) {
    ctx.effect(
      () =>
        ctx.tools.register(
          vTool({
            name: spec.name,
            description: spec.description,
            parameters: toDshParameters(spec.parameters),
            output: { schema: spec.outputSchema, render: renderOne },
            isConcurrencySafe: () => spec.isConcurrencySafe,
            timeoutMs: spec.timeoutMs,
            execute: async (args: unknown, exec?: unknown) =>
              invokeToolSpec(spec, args, {
                ctx,
                port,
                exec,
                caller: callerFromExec(exec),
                sessionControl: { reload: executeReload, allowShutdown: true },
                signal:
                  isRecord(exec) && exec.signal instanceof AbortSignal ? exec.signal : undefined,
              }),
          }),
        ),
      spec.effectKey,
    )
  }
  // 旧工具名不再注册；预执行 guard 把 UNKNOWN_TOOL 变成「改用哪个工具」的提示。
  ctx.effect(
    () => ctx.tools.guard((exec) => legacyToolHint(exec.name)),
    'dsh-blender-plugin: legacy-tool-migration-hint',
  )
}
