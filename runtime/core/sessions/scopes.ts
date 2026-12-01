// Scope declarations for 3.1 GUI sessions.
//
// A write declares what it mutates: the whole scene (exclusive), a Blender
// collection, an object-name prefix, one stable object identity, an aspect of the
// shared scene surface (aspect:), or a frame range (frames:). Grants are checked
// against those declarations; readers never need one.
//
// aspect:/frames: 是**声明式写作用域**：建模（prefix）、打光/材质/合成（aspect）、
// 动画（frames）因此能并行写入，而不必都退回 exclusive。aspect 是**闭集**（见 ASPECTS）：
// 拼错的名字不是"更窄"，而是 invalid_params —— 静默丢弃会退化成 exclusive。
// frames: 仍只用于静态 op；aspect: 允许 blender_py，写后按 ASPECTS 的 datablock 表审计。

export type ScopeKind = 'exclusive' | 'collection' | 'prefix' | 'object' | 'aspect' | 'frames'

export interface ScopeSpec {
  kind: ScopeKind
  value?: string
}

export const SCOPE_KINDS: readonly ScopeKind[] = [
  'exclusive',
  'collection',
  'prefix',
  'object',
  'aspect',
  'frames',
]

/** Datablock ids the post-write audit knows how to fingerprint (shared with the act wrapper). */
export type AspectDatablock =
  | 'lights'
  | 'cameras'
  | 'worlds'
  | 'materials'
  | 'scene.world'
  | 'scene.camera'
  | 'scene.render'
  | 'scene.node_tree'
  | 'scene.unit_settings'
  | 'scene.view_settings'
  | 'scene.gravity'
  | 'scene.frame_start'
  | 'scene.frame_end'
  | 'scene.frame_current'

export interface AspectSpec {
  name: AspectName
  /** Datablocks this aspect owns: a blender_py write may only touch these. */
  datablocks: readonly AspectDatablock[]
  /** Object types the aspect may create or edit (a light rig owns LIGHT objects). */
  objectTypes: readonly string[]
  summary: string
}

export type AspectName =
  'world' | 'render' | 'camera' | 'lights' | 'materials' | 'compositor' | 'scene_settings'

/**
 * The single table for "which datablocks belong to this aspect".
 *
 * It drives three things and must not be copied: the aspect name enum used by the
 * mutex (overlap/cover compare by name), the datablock coverage of the post-write
 * audit (auditAspectDatablocks), and the object types a blender_py call may touch
 * (light/camera objects belong to their aspect; MESH objects never do).
 */
export const ASPECTS: readonly AspectSpec[] = [
  {
    name: 'world',
    datablocks: ['worlds', 'scene.world'],
    objectTypes: [],
    summary: '世界环境（worlds datablock 与 scene.world 绑定）',
  },
  {
    name: 'render',
    datablocks: ['scene.render'],
    objectTypes: [],
    summary: '渲染设置（scene.render：引擎/分辨率/采样/帧率/输出）',
  },
  {
    name: 'camera',
    datablocks: ['cameras', 'scene.camera'],
    objectTypes: ['CAMERA'],
    summary: '机位（cameras datablock、scene.camera 绑定与 CAMERA 对象）',
  },
  {
    name: 'lights',
    datablocks: ['lights'],
    objectTypes: ['LIGHT'],
    summary: '灯光（lights datablock 与 LIGHT 对象）',
  },
  {
    name: 'materials',
    datablocks: ['materials'],
    objectTypes: [],
    summary: '材质（materials datablock 与节点树）',
  },
  {
    name: 'compositor',
    datablocks: ['scene.node_tree'],
    objectTypes: [],
    summary: '合成（scene.node_tree / use_nodes 合成节点树）',
  },
  {
    name: 'scene_settings',
    datablocks: ['scene.unit_settings', 'scene.view_settings', 'scene.gravity'],
    objectTypes: [],
    summary: '场景设置（单位、色彩管理 view_settings、重力；帧区间归 frames:）',
  },
]

export const ASPECT_NAMES: readonly AspectName[] = ASPECTS.map((spec) => spec.name)

/**
 * Audited datablocks that no aspect owns. The scene frame window is the only one:
 * frame ranges belong to frames:, which is static-op only, so a Python write that
 * touches them under an aspect is a violation by design (and is named in the
 * receipt) rather than silently allowed.
 */
export const UNOWNED_DATABLOCKS: readonly AspectDatablock[] = [
  'scene.frame_start',
  'scene.frame_end',
  'scene.frame_current',
]

const ASPECT_BY_NAME = new Map<string, AspectSpec>(ASPECTS.map((spec) => [spec.name, spec]))

/**
 * The table in the shape the blender_py wrapper receives. Python only fingerprints
 * the datablock ids; membership (which aspect owns which id) stays in ASPECTS.
 */
export function aspectAuditTable(): Record<string, { datablocks: string[]; objects: string[] }> {
  const out: Record<string, { datablocks: string[]; objects: string[] }> = {}
  for (const spec of ASPECTS) {
    out[spec.name] = { datablocks: [...spec.datablocks], objects: [...spec.objectTypes] }
  }
  return out
}

/**
 * The scope vocabulary as shown in invalid_params / grant refusals. ASPECTS is the
 * only place a face is declared, so adding one changes this string automatically.
 */
export function scopeVocabulary(): string {
  return (
    'exclusive | collection:NAME | prefix:PREFIX | object:NAME | ' +
    ASPECT_NAMES.map((name) => 'aspect:' + name).join(' | ') +
    ' | frames:START-END'
  )
}

/** The aspect table row for a name, or null (unknown names are never a surface). */
export function aspectSpec(name: unknown): AspectSpec | null {
  return ASPECT_BY_NAME.get(String(name === undefined || name === null ? '' : name).trim()) || null
}

/** A parsed frame range: both bounds are integers and start <= end. */
interface FrameRange {
  start: number
  end: number
}

/** Parse "START-END" (integers, START<=END); anything else is unparseable, not guessed. */
function parseFrameRange(text: string): FrameRange | null {
  const m = /^(\d+)\s*-\s*(\d+)$/.exec(text.trim())
  if (!m) return null
  const start = Number(m[1])
  const end = Number(m[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null
  return { start, end }
}

/** Normalize a kind's value; null means "this token is not a valid scope". */
function scopedValue(kind: ScopeKind, text: string): ScopeSpec | null {
  const raw = text.trim()
  if (!raw) return null
  if (kind === 'aspect') {
    // Closed enum: a typo must not create a private, non-overlapping surface.
    // Normalized to the table spelling, so receipts echo the canonical name.
    const spec = aspectSpec(raw)
    return spec ? { kind, value: spec.name } : null
  }
  if (kind === 'frames') {
    const range = parseFrameRange(raw)
    // Normalized so " 1 - 10 " and "1-10" are the same declaration everywhere
    // (receipts echo the parsed spec, so the spelling has to be stable).
    return range ? { kind, value: range.start + '-' + range.end } : null
  }
  return { kind, value: raw }
}

/**
 * Parse one scope token ("exclusive", "collection:COL_Lights", "prefix:LGT-",
 * "object:<uid>", "aspect:world", "frames:1-48").
 */
export function parseScope(value: unknown): ScopeSpec | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>
    const kind = String(rec.kind || '')
    if ((SCOPE_KINDS as string[]).includes(kind)) {
      const text = rec.value === undefined || rec.value === null ? '' : String(rec.value)
      if (kind === 'exclusive') return { kind: 'exclusive' }
      return scopedValue(kind as ScopeKind, text)
    }
    return null
  }
  const raw = String(value === undefined || value === null ? '' : value).trim()
  if (!raw) return null
  const at = raw.indexOf(':')
  if (at > 0) {
    const kind = raw.slice(0, at)
    const rest = raw.slice(at + 1)
    if (kind === 'exclusive') return { kind: 'exclusive' }
    if ((SCOPE_KINDS as string[]).includes(kind)) return scopedValue(kind as ScopeKind, rest)
    return null
  }
  if (raw === 'exclusive') return { kind: 'exclusive' }
  // A bare name is treated as a collection, matching the legacy lease spelling.
  return { kind: 'collection', value: raw }
}

/** The token list a type:"json" parameter arrives as: array, JSON array, or comma string. */
function scopeTokenList(value: unknown): unknown[] {
  // A JSON array or a comma-separated string is what tools receive from a
  // type:"json" parameter; both must mean the same list as a real array.
  let list: unknown[] = Array.isArray(value) ? value : [value]
  if (typeof value === 'string') {
    const raw = value.trim()
    if (raw.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (Array.isArray(parsed)) list = parsed
      } catch {
        /* not JSON: keep it as one token */
      }
    } else if (raw.includes(',')) list = raw.split(',')
  }
  return list
}

/** How an unparseable token is echoed back in invalid_params evidence. */
function scopeSpelling(item: unknown): string {
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const rec = item as Record<string, unknown>
    const kind = String(rec.kind === undefined || rec.kind === null ? '' : rec.kind).trim()
    const value = String(rec.value === undefined || rec.value === null ? '' : rec.value).trim()
    return value ? kind + ':' + value : kind
  }
  return String(item === undefined || item === null ? '' : item).trim()
}

export interface ScopeTokens {
  /** Every token that parsed: the only scopes an authorization may act on. */
  scopes: ScopeSpec[]
  /** Every non-empty token that did NOT parse (unknown kind, bad aspect, bad range). */
  invalid: string[]
}

/**
 * Authoritative, fail-closed parse. Gates use this: an invalid token must become
 * invalid_params, never an empty list that the write gate then defaults to
 * exclusive (a typo used to *widen* the write).
 *
 * Empty declarations (undefined / '' / [] / '') are not errors: "no scope" is the
 * documented exclusive default for the owner.
 */
export function parseScopeTokens(value: unknown): ScopeTokens {
  const scopes: ScopeSpec[] = []
  const invalid: string[] = []
  for (const item of scopeTokenList(value)) {
    if (item === undefined || item === null) continue
    if (typeof item === 'string' && !item.trim()) continue
    const parsed = parseScope(item)
    if (parsed) scopes.push(parsed)
    else invalid.push(scopeSpelling(item))
  }
  return { scopes, invalid }
}

/**
 * Lenient view of the same grammar: invalid tokens are dropped.
 *
 * Use only for echo/display/forwarding. Authorization paths must use
 * parseScopeTokens and turn its `invalid` list into invalid_params.
 */
export function parseScopes(value: unknown): ScopeSpec[] {
  return parseScopeTokens(value).scopes
}

/** True when two scope declarations may touch the same scene state. */
export function scopesOverlap(left: ScopeSpec, right: ScopeSpec): boolean {
  if (left.kind === 'exclusive' || right.kind === 'exclusive') return true
  if (left.kind !== right.kind) {
    // collection/object/prefix/aspect/frames target different identity spaces;
    // only an exact textual match is treated as overlap across kinds.
    return !!left.value && left.value === right.value
  }
  const a = String(left.value || '')
  const b = String(right.value || '')
  if (left.kind === 'prefix') return a.startsWith(b) || b.startsWith(a)
  if (left.kind === 'frames') {
    // Parallel animation work: two ranges collide only where the intervals really
    // intersect (frames:1-48 and frames:49-96 are separate jobs).
    const x = parseFrameRange(a)
    const y = parseFrameRange(b)
    if (!x || !y) return a === b
    return x.start <= y.end && y.start <= x.end
  }
  // exclusive is handled above; aspect/collection/object compare by name.
  return a === b
}

export function anyOverlap(left: ScopeSpec[], right: ScopeSpec[]): boolean {
  for (const a of left) for (const b of right) if (scopesOverlap(a, b)) return true
  return false
}

/** True when a grant scope covers a write scope (an exclusive grant covers everything). */
export function scopeCovers(grant: ScopeSpec, write: ScopeSpec): boolean {
  if (grant.kind === 'exclusive') return true
  if (write.kind === 'exclusive') return false
  if (grant.kind !== write.kind) return false
  const a = String(grant.value || '')
  const b = String(write.value || '')
  if (grant.kind === 'prefix') return b.startsWith(a)
  if (grant.kind === 'frames') {
    // Only a contained range is covered; a wider write needs a wider grant.
    const g = parseFrameRange(a)
    const w = parseFrameRange(b)
    if (!g || !w) return a === b
    return g.start <= w.start && w.end <= g.end
  }
  // exclusive/collection/object/aspect: the same identity covers itself.
  return a === b
}

export function scopesCover(granted: ScopeSpec[], writes: ScopeSpec[]): boolean {
  return writes.every((w) => granted.some((g) => scopeCovers(g, w)))
}

/**
 * Does a grant scope cover one changed object? Used after blender_py to report
 * writes that landed outside the declared scope (field 反馈 1: "py can only write
 * _probe_x"). Collections come from the addon's state delta, so a collection
 * grant is checked against real membership, not against the script's claim.
 *
 * aspect: 拥有的是"面"：该面的 datablock（由 auditAspectDatablocks 判）与少数对象类型
 * （灯光面拥有 LIGHT、机位面拥有 CAMERA —— 否则打光子代理连灯都不能加）。MESH 不属于
 * 任何面，因此 aspect:lights 改网格对象仍会被报成 scope_violation。objectType 缺省时
 * aspect 一律 false（保守：没有类型证据就不认领）。
 *
 * frames: 仍是纯帧区间，没有可认领的对象，一律 false。
 */
export function scopeCoversObject(
  scope: ScopeSpec,
  name: string,
  collections: string[] = [],
  objectType?: string,
): boolean {
  if (scope.kind === 'exclusive') return true
  if (scope.kind === 'frames') return false
  if (scope.kind === 'aspect') {
    const spec = aspectSpec(scope.value)
    const type = String(objectType || '')
      .trim()
      .toUpperCase()
    return !!spec && !!type && spec.objectTypes.indexOf(type) >= 0
  }
  const value = String(scope.value || '')
  if (!value) return false
  if (scope.kind === 'object') return name === value
  if (scope.kind === 'prefix') return name.startsWith(value)
  return collections.indexOf(value) >= 0
}
