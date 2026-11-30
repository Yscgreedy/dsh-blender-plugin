/**
 * 声明式 env schema —— DSH_BLENDER_* 的唯一真源。
 *
 * 待办收益审计（docs/待办收益审计-2026-11-30.md）把「配置看着对但不生效」归到两件事：解析顺序
 * 不可见、**读了没声明的键**。这一层解决第二件，也只解决第二件：
 *
 *   · 每个键先在这里声明（名字 → 文件键 / 默认值 / 谁在读 / 文档是否覆盖），
 *     `EnvName` 是从这张表推出的联合类型：runtime/config.ts 只能读声明过的名字，
 *     读错了 tsc 直接拒绝，不必等到真机上「配了没用」；
 *   · 表同时是文档与 doctor 的对齐点 —— config-env.test.ts 把「绕过 readEnv 直接
 *     process.env 直读」和「声明了却没进 docs/配置参考.md」都锁成显式失败。
 *
 * 边界：队列容量四个键（DSH_BLENDER_QUEUE_GPU/CPU/PENDING/OWNER_QUOTA）不在这里 ——
 * runtime/config-queue.ts 在自己的解析器里声明它们（含 invalid:env 的降级口径），
 * 本模块不复写第二份。WSL_DISTRO_NAME / LOCALAPPDATA 也不是配置键：平台事实在
 * runtime/config/platform.ts。
 */

/** 一条环境变量的声明。表里每个字段都要能被单测对拍，不许写「仅供参考」的字段。 */
export interface EnvSetting {
  /** 对应的配置文件键（点号表示嵌套）；null = 只有环境变量或纯诊断 */
  fileKey: string | null
  /** 内置默认值的文档口径；null = 不配置就是关闭 / 自动探测 */
  fallback: string | null
  /** 谁消费这个键：config.ts 组装 / blender-detect.ts 探测 / 只进 describeConfig 快照 */
  owner: 'config' | 'blender-detect' | 'diagnostic'
  /**
   * 文档缺口的原因（null = docs/配置参考.md 已覆盖这个变量名）。
   * 缺口清单由 config-env.test.ts 锁成固定集合：补文档要同时删条目，新增缺口要让测试红。
   */
  docGap: string | null
}

/**
 * 环境变量表（按名字排序）。加一个 DSH_* 的步骤固定为两步：
 * 先在这里声明，再在 runtime/config.ts 里用 `envValue` / `readEnv` 读。
 * 反向也成立：声明了没人读的键会被 config-env.test.ts 抓出来（声明即契约）。
 */
export const ENV_SCHEMA = {
  BLENDER_USER_CONFIG: {
    fileKey: 'blenderUserConfig',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  BLENDER_USER_SCRIPTS: {
    fileKey: 'blenderUserScripts',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_ADDON_HOST: {
    fileKey: 'addonHost',
    fallback: '127.0.0.1',
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_ADDON_PORT: {
    fileKey: 'addonPort',
    fallback: '9876',
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_ADDON_PROTOCOL: {
    fileKey: null,
    fallback: null,
    owner: 'diagnostic',
    docGap: '只进 describeConfig().env 快照（排错时确认 addon 协议版本），不是配置输入',
  },
  DSH_BLENDER_CONFIG: {
    fileKey: null,
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_EXE: {
    fileKey: null,
    fallback: null,
    owner: 'blender-detect',
    docGap: null,
  },
  DSH_BLENDER_GATEWAY_PORT: {
    fileKey: 'gatewayPort',
    fallback: '39877',
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_HOLDER: {
    fileKey: 'holder',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_HTTP_PORT: {
    fileKey: 'httpPort',
    fallback: '39877',
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_LAUNCH_AGENT_URL: {
    fileKey: 'launchAgentUrl',
    fallback: 'http://127.0.0.1:9878',
    owner: 'config',
    docGap: 'WSL 启动代理（microsoft/WSL#41173 规避）还没有写进 docs/配置参考.md 的变量表',
  },
  DSH_BLENDER_LEASE_TTL_MS: {
    fileKey: 'leaseTtlMs',
    fallback: '600000',
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_USER_CONFIG: {
    fileKey: 'blenderUserConfig',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_USER_SCRIPTS: {
    fileKey: 'blenderUserScripts',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_VIRTUAL_GUI: {
    fileKey: 'features.virtualGui',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_VIRTUAL_GUI_MAX: {
    fileKey: 'features.virtualGuiMax',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_WORKDIR: {
    fileKey: 'workDir',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_WORKER_PORT: {
    fileKey: 'workerPort',
    fallback: '9879',
    owner: 'config',
    docGap: null,
  },
  DSH_WORKER_PORT: {
    fileKey: 'workerPort',
    fallback: '9879',
    owner: 'config',
    docGap: 'DSH_BLENDER_WORKER_PORT 的早期别名（3.2 之前的写法）；文档只写正式名',
  },
} as const satisfies Record<string, EnvSetting>

export type EnvName = keyof typeof ENV_SCHEMA

/** 声明名字的稳定顺序（按名字排序），doctor 与单测共用。 */
export const ENV_NAMES = Object.keys(ENV_SCHEMA) as EnvName[]

/** 可注入的环境变量表：默认 process.env，单测传普通对象即可（不碰进程环境）。 */
export type EnvMap = Record<string, string | undefined>

export interface EnvHit {
  value: string
  /** 恒为 `env:<NAME>`：来源标记由表生成，不再由每个调用点手写。 */
  source: string
}

/**
 * 读一条**已声明**的环境变量。未设置 / 空串 → null（与原来的
 * `readString(process.env.X)` 同语义：空值是「没配」，不是「配成空」）。
 */
export function readEnv(name: EnvName, env: EnvMap = process.env): EnvHit | null {
  const raw = env[name]
  if (raw === undefined || raw === '') return null
  return { value: raw, source: 'env:' + name }
}

/** 只要值（未设置给 null）；「env → 配置文件 → 默认值」三段式在 config.ts 里拼。 */
export function envValue(name: EnvName, env: EnvMap = process.env): string | null {
  const hit = readEnv(name, env)
  return hit ? hit.value : null
}

/** describeConfig().env 快照：列出的键固定出现，未设置为 null（doctor / 日志 / 教程排错用）。 */
export function envSnapshot(
  names: readonly EnvName[],
  env: EnvMap = process.env,
): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const name of names) out[name] = envValue(name, env)
  return out
}
