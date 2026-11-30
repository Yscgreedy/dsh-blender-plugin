import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorMessage } from '../contracts/dynamic.js'
import type { HostContext } from './context.js'

export const BUNDLED_SKILL_PROVIDER = 'dsh-blender-plugin'
export const BUNDLED_SKILL_RANK = 600
/** `skills/` 根目录：每个子目录是一个随包技能（一目录一 SKILL.md）。 */
export const BUNDLED_SKILLS_DIR = fileURLToPath(new URL('../../skills/', import.meta.url))
/** 总入口技能（router）。它的名字固定，路由表里写着其余技能的分工。 */
export const BUNDLED_SKILL_ROUTER = 'blender-modeling'
/** 总入口技能目录；保持导出以兼容既有契约测试与 __internals。 */
export const BUNDLED_SKILL_DIR = path.join(BUNDLED_SKILLS_DIR, BUNDLED_SKILL_ROUTER)
const SKILL_FILE = 'SKILL.md'
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export interface BundledSkill {
  name: string
  description: string
  content: string
  /** SKILL.md 的绝对路径；测试与 __internals 用它断言发现逻辑。 */
  file: string
  dir: string
}
export interface BundledSkillProvider {
  name: string
  list: () => Promise<unknown[]>
  get: (...args: unknown[]) => Promise<unknown>
}
const bundledSkillCache = new Map<string, BundledSkill | null>()
let skillDirsCache: string[] | null = null
let bundledSkillWarned = false

/** 解析 SKILL.md 的 YAML frontmatter（只取本插件需要的 name/description；不引 yaml 依赖）。 */
export function parseSkillFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!m) return { meta: {}, body: raw }
  const meta: Record<string, string> = {}
  let key = ''
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (kv) {
      key = kv[1]
      let v = kv[2].trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
        v = v.slice(1, -1)
      meta[key] = v
      continue
    }
    // YAML 折叠/多行 continuation：缩进行并进上一个 key
    if (key && /^\s+\S/.test(line)) meta[key] = (meta[key] ? meta[key] + ' ' : '') + line.trim()
  }
  return { meta, body: raw.slice(m[0].length) }
}

/**
 * 发现 `skills/<name>/SKILL.md`。router 永远排第一，其余按目录名排序 —— 候选顺序稳定，
 * 宿主的列表与测试断言都不依赖文件系统枚举顺序。
 */
export function listBundledSkillDirs(): string[] {
  if (skillDirsCache !== null) return skillDirsCache
  try {
    const names = readdirSync(BUNDLED_SKILLS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && SKILL_NAME_RE.test(entry.name))
      .map((entry) => entry.name)
      .filter((name) => existsSync(path.join(BUNDLED_SKILLS_DIR, name, SKILL_FILE)))
      .sort((a, b) => a.localeCompare(b))
    skillDirsCache = names.sort((a, b) =>
      a === BUNDLED_SKILL_ROUTER ? -1 : b === BUNDLED_SKILL_ROUTER ? 1 : 0,
    )
  } catch {
    skillDirsCache = []
  }
  return skillDirsCache
}

/** 读一个技能包（按目录）。frontmatter 不合法或文件缺失返回 null。 */
export function readBundledSkill(dir: string = BUNDLED_SKILL_DIR): BundledSkill | null {
  const resolved = path.resolve(dir)
  const cached = bundledSkillCache.get(resolved)
  if (cached !== undefined) return cached
  let skill: BundledSkill | null = null
  try {
    const file = path.join(resolved, SKILL_FILE)
    const raw = readFileSync(file, 'utf8')
    const { meta, body } = parseSkillFrontmatter(raw)
    const name = String(meta.name || '').trim()
    const description = String(meta.description || '').trim()
    // 目录名必须与 frontmatter name 一致：否则路由表指向的名字找不到真文件。
    if (SKILL_NAME_RE.test(name) && description && name === path.basename(resolved))
      skill = { name, description, content: body, file, dir: resolved }
  } catch {
    skill = null
  }
  bundledSkillCache.set(resolved, skill)
  return skill
}

/** 读全部技能包（跳过缺文件 / frontmatter 不合法的目录，不影响其余技能）。 */
export function readBundledSkills(): BundledSkill[] {
  const out: BundledSkill[] = []
  for (const name of listBundledSkillDirs()) {
    const skill = readBundledSkill(path.join(BUNDLED_SKILLS_DIR, name))
    if (skill) out.push(skill)
  }
  return out
}

function candidateOf(skill: BundledSkill): Record<string, unknown> {
  return {
    name: skill.name,
    description: skill.description,
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'bundled',
    provider: BUNDLED_SKILL_PROVIDER,
    rank: BUNDLED_SKILL_RANK,
    resourceBase: { kind: 'directory', path: skill.dir.split(path.sep).join('/') },
    path: skill.file,
    locator: skill.file,
  }
}

/**
 * 宿主可能用三种形状调 get：候选对象（list 的返回）、技能名字符串、或带 name 的任意对象。
 * 认不出来时回落到 router —— 与 v2.2.0 的单技能行为一致。
 */
function skillFromSelection(selection: unknown): BundledSkill | null {
  let name: string | null = null
  if (typeof selection === 'string') name = selection
  else if (selection && typeof selection === 'object') {
    const candidate = selection as { name?: unknown; path?: unknown }
    if (typeof candidate.name === 'string' && SKILL_NAME_RE.test(candidate.name))
      name = candidate.name
    else if (typeof candidate.path === 'string') name = path.basename(path.dirname(candidate.path))
  }
  if (name === null) return readBundledSkill()
  if (!SKILL_NAME_RE.test(name) || !listBundledSkillDirs().includes(name)) return null
  return readBundledSkill(path.join(BUNDLED_SKILLS_DIR, name))
}

export function createBundledSkillProvider(): BundledSkillProvider | null {
  const skills = readBundledSkills()
  if (skills.length === 0) return null
  return {
    name: BUNDLED_SKILL_PROVIDER,
    // ⚠ 必须是 Promise（async）：宿主 registry 的 waitWithAbort 在调用方带 signal 时会对返回值
    // 直接 `promise.then(...)`（dsh-skill/lib 每一条模型侧 lookup 都带 signal）——
    // 同步返回会抛 `promise.then is not a function`，provider 被静默 skip，skill 实际加载不了。
    list: async () => readBundledSkills().map(candidateOf),
    get: async (...args: unknown[]) => {
      const skill = skillFromSelection(args[0])
      if (!skill) throw new Error('bundled skill not found: ' + String(args[0]))
      return { ...candidateOf(skill), content: skill.content }
    },
  }
}

function warn(ctx: HostContext, message: string): void {
  try {
    ctx.logger?.warn?.(message)
  } catch {
    /* 日志失败不影响工具面 */
  }
}

/**
 * 把随包 skill 注册进宿主的 skills 注册表（可选能力，失败只告警）。
 * 用 ctx.inject(['skills'], cb) 延迟到服务可用时再注册：宿主若没有 skill 服务，
 * 这个子 fiber 一直待命即可，**不会**让插件本身起不来。
 */
export function registerBundledSkill(ctx: HostContext): void {
  const provider = createBundledSkillProvider()
  if (provider === null) {
    if (!bundledSkillWarned) {
      bundledSkillWarned = true
      warn(
        ctx,
        'bundled skill 未注册：skills/blender-modeling/SKILL.md 缺失或 frontmatter 不合法（不影响工具面）',
      )
    }
    return
  }
  const mount = (c: HostContext) => {
    try {
      c.skills?.registerProvider(() => provider)
    } catch (e: unknown) {
      warn(ctx, 'bundled skill 注册失败：' + errorMessage(e) + '（不影响工具面）')
    }
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['skills'], (c: HostContext) => mount(c))
    else if (ctx.skills && typeof ctx.skills.registerProvider === 'function') mount(ctx)
  } catch (e: unknown) {
    warn(ctx, 'bundled skill 挂载失败：' + errorMessage(e) + '（不影响工具面）')
  }
}
