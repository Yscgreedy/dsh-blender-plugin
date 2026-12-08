/** 插件生命周期装配：自动拉起、15s 常驻看护、卸载清句柄（与工具面解耦）。 */
import { killChildHandle } from './host/backend/index.js'
import { startGatewayBootstrap, startGatewayWatchdog } from './host/backend/watchdog.js'
import { reloadOnce } from './host/reload/index.js'
import type { HostContext } from './host/context.js'

export function registerLifecycle(ctx: HostContext, port: number, autoStart: boolean): void {
  startGatewayBootstrap(port, {
    autoStart,
    refreshManifest: true,
    onSettled: () => reloadOnce({ port, settle: true }),
  })

  ctx.effect(() => startGatewayWatchdog(port, { unrefTimer: true }), 'dsh-blender-plugin: watchdog')

  ctx.effect(
    () => () => {
      // H4（dispose 收干净）：杀进程树；优雅收尾在异步面 reloadOnce，同步 dispose 只清句柄。
      killChildHandle()
    },
    'dsh-blender-plugin: backend',
  )
}
