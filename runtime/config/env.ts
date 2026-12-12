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
 * 边界（谁解析谁声明，名字只在这里登记一次）：
 *   · 队列容量四个键（DSH_BLENDER_QUEUE_GPU/CPU/PENDING/OWNER_QUOTA）由
 *     runtime/config-queue.ts 解析（含 invalid:env 降级口径），owner 记为 config；
 *   · 图像预算三个键（DSH_BLENDER_IMAGE_*）由 runtime/config-image.ts 解析，owner=config-image；
 *   · 人类同意五个键（DSH_BLENDER_VIRTUAL_GUI_CONSENT / DSH_BLENDER_CONSENT_*）由
 *     runtime/core/sessions 解析，owner=consent；
 *   · Windows helper 路径（DSH_HIDDEN_DESKTOP_HELPER）由 runtime/display/helper-path.ts 解析，owner=display。
 * 解析器各自保留（有效果更好的降级口径），但**名字与默认值只有这一份**：
 * config-env.test.ts 扫 runtime/** 与 src/**，任何出现表外 DSH_ 名字的地方都会变红。
 * WSL_DISTRO_NAME / LOCALAPPDATA 不是配置键：平台事实在 runtime/config/platform.ts。
 *
 * `.env` 边界（2026-12-05 现场）：DSH 宿主的 env 分层加载器把**整个 `DSH_` 前缀**当
 * bootstrap-only —— `~/.dsh/.env` 或工程目录 `.env` 里出现任何 `DSH_*` 名字，宿主在启动期
 * 直接抛错（loadLayeredEnv → DesktopHostFatalError），进程起不来。因此本表里的键一律不能
 * 靠 `.env` 生效，只有两条合法路径：
 *   ① **启动环境导出**（cmd `set X=… && dsh.exe` / PowerShell `$env:X=…` / bash `export X=…`）；
 *   ② 声明了 `fileKey` 的键走**插件配置文件**（`~/.dsh/dsh-blender.config.json`）。
 * 判据：凡是「运行期可改、不决定进程怎么启动」的开关都必须给 fileKey —— 否则它唯一的入口
 * 就是启动环境，而用户最容易想到的 `.env` 恰好是唯一会炸的那条路。
 * 因此 3.4.1 起删掉了一批**只有启动环境一个入口**的隐藏开关（它们的自然写法恰好是唯一会炸的
 * `.env`）：等 GUI 就绪窗口改走 `POST /launch` 请求体 `waitMs`，virtual-gui 握手超时改走配置文件
 * `features.virtualGuiHandshakeMs`，`/doctor` 的 forceNoAddon 只留查询参数/工具参数。
 * 对应地，运行时能改的开关一律补了 fileKey（见下表），删掉的是没有安全入口的那些。
 *
 * Trace（调用统计）自 #78 起已彻底移出环境变量与 `dsh-blender.config.json`，统一收口到
 * `~/.dsh/dsh-blender.trace.json` 并由面板管理。
 */

/** 一条环境变量的声明。表里每个字段都要能被单测对拍，不许写「仅供参考」的字段。 */
export interface EnvSetting {
  /** 对应的配置文件键（点号表示嵌套）；null = 只有环境变量或纯诊断 */
  fileKey: string | null
  /** 内置默认值的文档口径；null = 不配置就是关闭 / 自动探测 */
  fallback: string | null
  /**
   * 谁消费这个键：config.ts 组装 / blender-detect.ts 探测 / 只进 describeConfig 快照 /
   * 图像预算解析（config-image.ts）/ 人类同意策略（core/sessions）/ Windows helper 定位（display/helper-path.ts）
   */
  owner: 'config' | 'blender-detect' | 'diagnostic' | 'config-image' | 'consent' | 'display'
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
    docGap: null,
  },
  DSH_BLENDER_CONFIG: {
    fileKey: null,
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_CONSENT_DIR: {
    fileKey: null,
    fallback: null,
    owner: 'consent',
    docGap: null,
  },
  DSH_BLENDER_CONSENT_MIN_INTERVAL_MS: {
    fileKey: null,
    fallback: '60000',
    owner: 'consent',
    docGap: null,
  },
  DSH_BLENDER_CONSENT_POLICY_FILE: {
    fileKey: null,
    fallback: null,
    owner: 'consent',
    docGap: null,
  },
  DSH_BLENDER_EXE: {
    fileKey: 'blenderExe',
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
  DSH_BLENDER_IMAGE_MAX_EDGE: {
    fileKey: 'image.maxEdge',
    fallback: '1300',
    owner: 'config-image',
    docGap: null,
  },
  DSH_BLENDER_IMAGE_MAX_PX: {
    fileKey: 'image.maxPixels',
    fallback: '1690000',
    owner: 'config-image',
    docGap: null,
  },
  DSH_BLENDER_IMAGE_PROFILE: {
    fileKey: 'image.profile',
    fallback: 'deepseek',
    owner: 'config-image',
    docGap: null,
  },
  DSH_BLENDER_LAUNCH_AGENT_URL: {
    fileKey: 'launchAgentUrl',
    fallback: 'http://127.0.0.1:9878',
    owner: 'config',
    docGap: null,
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
  DSH_BLENDER_VIRTUAL_GUI_CONSENT: {
    fileKey: 'virtualGuiConsent',
    fallback: 'manual',
    owner: 'consent',
    docGap: null,
  },
  DSH_BLENDER_VIRTUAL_GUI_MAX: {
    fileKey: 'features.virtualGuiMax',
    fallback: null,
    owner: 'config',
    docGap: null,
  },
  DSH_BLENDER_VIRTUAL_GUI_WAIT_MS: {
    fileKey: null,
    fallback: '20000',
    owner: 'consent',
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
  DSH_HIDDEN_DESKTOP_HELPER: {
    fileKey: 'hiddenDesktopHelper',
    fallback: null,
    owner: 'display',
    docGap: null,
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
