import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import * as plugin from '../../../../src/index'
import { pkgPath } from '../../../helpers/pkg'

// v2.2.0 bundled skill: the skill ships inside the plugin. Silent failure here
// would make users believe they have the skill while the directory is missing,
// so the asset tree, frontmatter, provider shape and registration path are all
// asserted without starting DSH.
//
// v3.3.1 split: skills/ now holds a router plus task shards (one directory each).
// The gates below keep the split honest: every directory is discovered, its
// frontmatter name matches its directory, and the router really routes to every
// shard — a shard nobody can reach is dead weight in the package.

const SKILLS_DIR = pkgPath('skills')
const SKILL_DIR = path.join(SKILLS_DIR, 'blender-modeling')
const SKILL_FILE = path.join(SKILL_DIR, 'SKILL.md')
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const stripFrontmatter = (raw: string) => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  return match ? raw.slice(match[0].length) : raw
}
const skillDirs = () =>
  fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(SKILLS_DIR, e.name, 'SKILL.md')))
    .map((e) => e.name)

describe('bundled skill asset tree', () => {
  it('ships a router SKILL.md with a valid frontmatter', () => {
    const raw = fs.readFileSync(SKILL_FILE, 'utf8')
    expect(raw.startsWith('---\n') || raw.startsWith('---\r\n')).toBe(true)
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
    expect(match).not.toBeNull()
    expect(raw).toContain('name: blender-modeling')
    expect(raw).toContain('description:')
    // 分片后 router 只保留全局语义与路由表：它是"入口"，不是全本。
    expect(raw.split(/\r?\n/).length).toBeLessThan(400)
  })

  it('ships the task shards, each with its own SKILL.md', () => {
    const dirs = skillDirs()
    expect(dirs).toContain('blender-modeling')
    for (const dir of dirs) {
      const raw = fs.readFileSync(path.join(SKILLS_DIR, dir, 'SKILL.md'), 'utf8')
      expect(raw, dir).toContain('name: ' + dir)
      expect(raw, dir).toContain('compatibility:')
      expect(raw.split(/\r?\n/).length, dir).toBeGreaterThan(30)
    }
    // 分片数量：router + 7 个任务页。少一页意味着某一类做法没处可去。
    expect(dirs.length).toBeGreaterThanOrEqual(8)
  })

  it('states the surface counts once, in the router only', () => {
    // 计数只允许出现在 router：sync_counts 与 skill-counts 也只刷那一处。
    // 分片里重复写一遍，catalog 一改就静默漂移，而且是模型最容易被误导的地方。
    for (const dir of skillDirs()) {
      if (dir === 'blender-modeling') continue
      const raw = fs.readFileSync(path.join(SKILLS_DIR, dir, 'SKILL.md'), 'utf8')
      expect(raw, dir + ' 重复写了 family / op 计数').not.toMatch(/\d+\s*个\s*family/)
      expect(raw, dir + ' 重复写了 tool 计数').not.toMatch(/\d+\s*个模型工具/)
      expect(raw, dir + ' 重复写了协议版本').not.toContain('protocol ' + '12')
    }
  })

  it('routes from the router to every shard it ships', () => {
    const router = fs.readFileSync(SKILL_FILE, 'utf8')
    const unreachable = skillDirs().filter(
      (dir) => dir !== 'blender-modeling' && !router.includes(dir),
    )
    expect(unreachable, 'router 路由表漏掉的技能：' + unreachable.join(', ')).toEqual([])
  })

  it('keeps a receipt contract at the end of every task page', () => {
    for (const dir of skillDirs()) {
      if (dir === 'blender-modeling') continue
      const raw = fs.readFileSync(path.join(SKILLS_DIR, dir, 'SKILL.md'), 'utf8')
      expect(raw, dir + ' 缺 ## 回执契约').toContain('## 回执契约')
    }
  })

  it('ships references, LICENSE, NOTICE and README without temp files', () => {
    for (const file of [
      'modeling-overview.md',
      'multiview-calibration.md',
      '参考图通用还原SOP.md',
      '验收清单.md',
      '踩坑对照表.md',
    ]) {
      expect(fs.existsSync(path.join(SKILL_DIR, 'references', file)), file).toBe(true)
    }
    for (const file of ['LICENSE', 'NOTICE.md', 'README.md'])
      expect(fs.existsSync(path.join(SKILL_DIR, file)), file).toBe(true)
    const bad: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(bak|tmp|orig)$|\.bak-|~$/.test(entry.name))
          bad.push(path.relative(pkgPath(), full))
      }
    }
    walk(SKILL_DIR)
    expect(bad).toEqual([])
  })

  it('packs skills and keeps the package metadata', () => {
    const pkg = JSON.parse(fs.readFileSync(pkgPath('package.json'), 'utf8'))
    expect(pkg.files).toContain('skills')
    expect(pkg.name).toBe('dsh-blender-plugin')
    expect(pkg.license).toBe('BSD-3-Clause')
  })
})

describe('bundled skill provider', () => {
  const bs = (plugin.__internals as any).bundledSkill

  it('resolves the bundled provider contract', () => {
    expect(bs).toBeTruthy()
    expect(path.resolve(bs.dir)).toBe(path.resolve(SKILL_DIR))
    expect(path.resolve(bs.skillsDir)).toBe(path.resolve(SKILLS_DIR))
    expect(bs.router).toBe('blender-modeling')
    expect(NAME_RE.test(bs.provider)).toBe(true)
    expect(bs.rank).toBe(600)
    expect(bs.createProvider()).not.toBeNull()
  })

  it('discovers every skill directory, router first', () => {
    const dirs = bs.listDirs() as string[]
    expect(dirs[0]).toBe('blender-modeling')
    for (const dir of skillDirs()) expect(dirs).toContain(dir)
    const skills = bs.readAll() as { name: string }[]
    expect(skills).toHaveLength(dirs.length)
    expect(skills.map((s) => s.name)).toEqual(dirs)
  })

  it('lists every candidate and gets the one that was asked for', async () => {
    const provider = bs.createProvider()
    expect(provider.name).toBe(bs.provider)
    const candidates = (await provider.list({ cwd: pkgPath() })) as any[]
    expect(candidates).toHaveLength(skillDirs().length)
    expect(candidates[0].name).toBe('blender-modeling')
    const withSignal = provider.list({ cwd: pkgPath(), signal: new AbortController().signal })
    expect(typeof withSignal.then).toBe('function')
    expect(await withSignal).toHaveLength(candidates.length)
    for (const candidate of candidates) {
      expect(NAME_RE.test(candidate.name), candidate.name).toBe(true)
      expect(candidate.invocation).toMatchObject({ modelInvocable: true, userInvocable: true })
      expect(candidate.source).toBe('bundled')
      expect(candidate.provider).toBe(provider.name)
      expect(candidate.rank).toBe(600)
      expect(candidate.resourceBase.kind).toBe('directory')
      expect(fs.existsSync(candidate.resourceBase.path), candidate.name).toBe(true)
      expect(path.resolve(candidate.path)).toBe(
        path.resolve(SKILLS_DIR, candidate.name, 'SKILL.md'),
      )
      const def = (await provider.get(candidate, {})) as any
      expect(def.name).toBe(candidate.name)
      expect(def.content.startsWith('---\n')).toBe(false)
      expect(def.content).toBe(
        stripFrontmatter(
          fs.readFileSync(path.join(SKILLS_DIR, candidate.name, 'SKILL.md'), 'utf8'),
        ),
      )
      expect(def.content.length).toBeGreaterThan(2000)
    }
    const withSignalGet = provider.get(candidates[1], {
      signal: new AbortController().signal,
    }) as any
    expect(typeof withSignalGet.then).toBe('function')
    const router = (await provider.get(candidates[0], {})) as any
    expect(router.content).toContain('# Blender 建模流程')
  })

  it('accepts a name string as well as a candidate object', async () => {
    const provider = bs.createProvider()
    const byName = (await provider.get('blender-workflow', {})) as any
    expect(byName.name).toBe('blender-workflow')
    expect(byName.content).toContain('# 运行通道与状态机')
    await expect(provider.get('no-such-skill', {})).rejects.toThrow(/not found/)
  })

  it('parses frontmatter edge cases', () => {
    const pf = bs.parseFrontmatter
    expect(pf('---\nname: demo-skill\ndescription: "a quoted line"\n---\nbody\n').meta.name).toBe(
      'demo-skill',
    )
    expect(
      pf('---\nname: demo-skill\ndescription: "a quoted line"\n---\nbody\n').meta.description,
    ).toBe('a quoted line')
    expect(pf('---\nname: demo-skill\ndescription: "a quoted line"\n---\nbody\n').body).toBe(
      'body\n',
    )
    expect(pf("---\nname: x\ndescription: 'single'\n---\n").meta.description).toBe('single')
    expect(pf('---\nname: x\ndescription: line one\n  line two\n---\nx').meta.description).toBe(
      'line one line two',
    )
    expect(pf('no frontmatter here')).toMatchObject({ body: 'no frontmatter here' })
  })

  it('registers through ctx.inject, direct ctx.skills, or not at all', async () => {
    let injected: string[] | null = null
    let registered: any = null
    const fakeCtx = {
      logger: { warn() {} },
      inject(deps: string[], cb: (scope: any) => void) {
        injected = deps
        cb({
          skills: {
            registerProvider(factory: (ctx: any) => any) {
              registered = factory({})
            },
          },
        })
      },
    }
    expect(() => bs.register(fakeCtx)).not.toThrow()
    expect(injected).toEqual(['skills'])
    expect(registered.name).toBe(bs.provider)
    expect(await registered.list({ cwd: pkgPath() })).toHaveLength(skillDirs().length)

    let direct: any = null
    expect(() =>
      bs.register({
        skills: {
          registerProvider(factory: (ctx: any) => any) {
            direct = factory({})
          },
        },
        logger: { warn() {} },
      }),
    ).not.toThrow()
    expect(direct.name).toBe(bs.provider)
    expect(() => bs.register({ logger: { warn() {} } })).not.toThrow()
  })

  it('does not reference deprecated blender_run or action="txn" in any SKILL.md', () => {
    for (const dir of skillDirs()) {
      const raw = fs.readFileSync(path.join(SKILLS_DIR, dir, 'SKILL.md'), 'utf8')
      expect(raw, dir).not.toContain('blender_run')
      expect(raw, dir).not.toMatch(/action=["']?txn\b/)
    }
  })
})
