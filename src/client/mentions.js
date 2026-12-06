'use strict'

var env = require('./env.js')
var backend = env.backend
var fetchJSON = env.fetchJSON

/** ref 前缀 → 允许的种类（`object:<name>` / `material:<name>` / `collection:<name>`）。 */
var REF_KINDS = { object: true, material: true, collection: true }

/**
 * 拆 ref：`object:Cube` → `{kind:"object", name:"Cube"}`；裸 `Cube` → `{kind:"object", name:"Cube"}`。
 * 裸值按 object 处理 ⇒ 契约 §2.5 里那两行 codec 写法（`'@'+ref`、`'<blender-object>'+ref+'</blender-object>'`）
 * 对裸 ref **逐字成立**，对带前缀的 ref 则给出更准确的模型文本。
 */
function splitRef(ref) {
  var s = String(ref === null || ref === undefined ? '' : ref)
  var i = s.indexOf(':')
  if (i > 0) {
    var kind = s.slice(0, i)
    if (REF_KINDS[kind] === true) return { kind: kind, name: s.slice(i + 1) }
  }
  return { kind: 'object', name: s }
}

/**
 * `@` 候选数据源：`GET /host/scene-items?q=<query>`。
 * 按 对象 / 材质 / 集合 用 `section` 分组（候选**没有**缩略图字段，契约 §2.5）。
 * **失败必须返回 `[]` 且不抛** —— 抛了会污染输入框。
 */
async function sceneItemCandidates(req) {
  try {
    var q = req && typeof req.query === 'string' ? req.query : ''
    var r = await fetchJSON(backend() + '/host/scene-items?q=' + encodeURIComponent(q))
    if (!r.ok || !r.body || r.body.ok !== true) return []
    var out = []
    // [响应字段, section 名, ref 前缀, icon]
    var groups = [
      ['objects', '对象', 'object', 'file'],
      ['materials', '材质', 'material', 'file'],
      ['collections', '集合', 'collection', 'folder'],
    ]
    for (var g = 0; g < groups.length; g++) {
      var list = r.body[groups[g][0]]
      if (!list || typeof list.length !== 'number') continue
      for (var i = 0; i < list.length; i++) {
        var it = list[i]
        if (!it || !it.name) continue
        var name = String(it.name)
        out.push({
          name: name,
          label: name,
          description: groups[g][0] === 'objects' ? String(it.type || 'OBJECT') : groups[g][1],
          icon: groups[g][3],
          section: groups[g][1],
          value: groups[g][2] + ':' + name,
        })
      }
    }
    return out
  } catch (e) {
    return []
  }
}

/** 选中一个候选 → ReferenceInsert（契约 §2.5）。 */
function onPickItem(pick) {
  var c = pick && pick.candidate ? pick.candidate : {}
  var ref = typeof c.value === 'string' && c.value ? c.value : String(c.name || '')
  var parts = splitRef(ref)
  return {
    insert: {
      source: 'blender',
      ref: ref,
      label: parts.name,
      appearance: 'file',
      clipboardText: '@' + parts.name,
    },
  }
}

/** ref ↔ 文本/剪贴板投影（契约 §2.5；`serialize` 是"@提及 → 模型文本"的正式通道）。 */
var blenderCodec = {
  clipboardText: function (ref) {
    return '@' + splitRef(ref).name
  },
  serialize: function (ref) {
    var parts = splitRef(ref)
    return Promise.resolve(
      '<blender-' + parts.kind + '>' + parts.name + '</blender-' + parts.kind + '>',
    )
  },
}

module.exports = {
  splitRef: splitRef,
  sceneItemCandidates: sceneItemCandidates,
  onPickItem: onPickItem,
  blenderCodec: blenderCodec,
}
