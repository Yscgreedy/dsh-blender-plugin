/**
 * dsh-blender-plugin —— host 侧生命周期与工具面装配。
 *
 * 这里只做装配：配置 schema / 看护 / 15 个工具注册 / 测试接缝。
 * 具体实现按层拆在 contracts/ host/ tools/ plan/ utils/ ui/。
 */
import { HOLDER, PLUGIN_VERSION } from './constants.js'
import { z, schemaResolve } from './contracts/tool.js'
import { losslessSanitize } from './contracts/lossless.js'
import { asRecord } from './contracts/dynamic.js'
import { resolveHttpPort, setGatewayConsentMode } from './host/backend/index.js'
import { registerSchemaDiagnostic } from './tools/schema-diagnostic.js'
import { registerLifecycle } from './plugin-lifecycle.js'
import { registerTools } from './tools/index.js'
import { registerTuiHost } from './tui/index.js'
import { errorLine, redactSecrets, toolError } from './tools/errors.js'
import {
  BUNDLED_SKILL_DIR,
  BUNDLED_SKILL_PROVIDER,
  BUNDLED_SKILL_RANK,
  BUNDLED_SKILL_ROUTER,
  BUNDLED_SKILLS_DIR,
  createBundledSkillProvider,
  listBundledSkillDirs,
  parseSkillFrontmatter,
  readBundledSkill,
  readBundledSkills,
  registerBundledSkill,
} from './host/skill.js'
import { frameDedupe, resetFrameCache } from './utils/frame-cache.js'
import { CARD_SPECS, cardPresenters } from './ui/cards.js'
import type { HostContext } from './host/context.js'

export const name = 'dsh-blender-plugin'
export const inject = ['tools']

export interface Config {
  port: number
  autoStart: boolean
  /** v2.6.1：dsh-TUI 宿主半边（选中 chip / 页脚字段 / @ 提及 / /blender 命令）；只在有对应接缝的宿主生效 */
  tui: boolean
  /**
   * v3.3.1：virtual-gui 的人工确认策略 auto | manual | deny | env(默认)。
   * 落 profile、由宿主在拉起 Gateway 时注入；面板会常显 auto 状态。
   * 可选：旧配置 / 旧宿主不写这一项时按 'env' 处理。
   */
  virtualGuiConsent?: string
}

// v1.0.1：z 不可用时（降级模式）不给 schema —— 宿主不会因为这里再抛一次而整体失败。
export const Config = z
  ? z.object({
      port: z.natural().default(resolveHttpPort()),
      autoStart: z.boolean().default(true),
      tui: z.boolean().default(true),
      virtualGuiConsent: z.string().default('env'),
    })
  : undefined

export function apply(ctx: HostContext, config: Config): void {
  // v2.2.0：随包 skill 自动注册（可选能力；失败不影响工具面）。
  // 放在 degraded 分支之前 —— 即使 schemastery 解析失败、工具降级，技能内容也仍然可用。
  registerBundledSkill(ctx)

  // v1.0.1（issue #10）：解析失败 ⇒ 降级但不消失（见 registerSchemaDiagnostic）。
  if (!z) {
    registerSchemaDiagnostic(ctx)
    return
  }

  // 防御性读配置：schema 正常时宿主会补默认值，但降级/宿主差异都不该让这里再抛。
  const cfgIn = asRecord(config)
  const port =
    Number.isFinite(Number(cfgIn.port)) && Number(cfgIn.port) > 0
      ? Number(cfgIn.port)
      : resolveHttpPort()
  const autoStart = cfgIn.autoStart === undefined ? true : !!cfgIn.autoStart
  // v3.3.1：profile 里的 virtualGuiConsent（auto|manual|deny）转成 Gateway 的同意策略；
  // 'env'/缺省 = 不注入，交给环境变量与配置文件（它们读一次就生效，不必重启）。
  setGatewayConsentMode(cfgIn.virtualGuiConsent)

  // 注册顺序必须保持 v2.6.2：TUI → 看护/后端 effects → 15 个工具。
  // Cordis 逆序释放 effects，先注册 TUI/生命周期、后注册工具，卸载时才会先释放工具再杀后端。
  // v2.6.1：dsh-TUI 宿主半边（契约 v2.3 增补）。各块按接缝是否存在启用；Web / headless 上什么都不做。
  if (cfgIn.tui !== false) registerTuiHost(ctx, { port: port, holder: HOLDER })
  registerLifecycle(ctx, port, autoStart)
  // 工具面：6 个工具按 v2.6.2 原顺序注册（各工具的 ctx.effect 键不变）
  registerTools(ctx, port)
}

/* ────────────────────────────────────────────────────────────────────────────
 * v0.9.4：**测试接缝**。tests/unit/js/contract/lossless.test.ts 直接 import 本模块，就能拿到
 *   ① 失败回执构造点（toolError）与出口消毒器（losslessSanitize）
 *   ② 随包 skill / 卡片等装配面
 * 回执本身的构造在 src/tools/receipt.ts（唯一构造器），不从这里转出。
 * 然后用**宿主的真校验器**（dsh-util-values 的 snapshotJsonValue）断言：
 * "本插件任何一个回执都过得了 lossless-JSON 门"。
 * 这是把「返回通道」从"靠人记得别写 undefined"变成"机器每次回归都验"的唯一办法。
 * ──────────────────────────────────────────────────────────────────────────── */
export const __internals = {
  frameDedupe: frameDedupe,
  resetFrameCache: resetFrameCache,
  losslessSanitize: losslessSanitize,
  toolError: toolError,
  redactSecrets: redactSecrets,
  errorLine: errorLine,
  PLUGIN_VERSION: PLUGIN_VERSION,
  schemaResolve: schemaResolve,
  bundledSkill: {
    /** 总入口技能目录（router）。 */
    dir: BUNDLED_SKILL_DIR,
    /** `skills/` 根目录：一目录一技能。 */
    skillsDir: BUNDLED_SKILLS_DIR,
    router: BUNDLED_SKILL_ROUTER,
    provider: BUNDLED_SKILL_PROVIDER,
    rank: BUNDLED_SKILL_RANK,
    read: readBundledSkill,
    readAll: readBundledSkills,
    listDirs: listBundledSkillDirs,
    createProvider: createBundledSkillProvider,
    register: registerBundledSkill,
    parseFrontmatter: parseSkillFrontmatter,
  },
  cards: { specs: CARD_SPECS, presenters: cardPresenters },
}
