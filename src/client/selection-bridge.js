'use strict'

var React = require('react')
var env = require('./env.js')

var SELECTION_POLL_MS = env.SELECTION_POLL_MS
var SELECTION_DRAFT_NAME_LIMIT = env.SELECTION_DRAFT_NAME_LIMIT
var SUB_DRAFT_INDEX_LIMIT = env.SUB_DRAFT_INDEX_LIMIT
var backend = env.backend
var errText = env.errText
var fetchJSON = env.fetchJSON
var postJSON = env.postJSON
var readDraftInfo = env.readDraftInfo
var notifyError = env.notifyError

/**
 * v2.4：编辑模式 / 姿态模式的子元素选中 → 草稿文本。
 * 网格给 点/边/面 计数 + 索引样例；骨架给选中的骨骼名；曲线/晶格给控制点计数。
 * 完整数组在 payload 里（get_selection 也能查），这里只列前 SUB_DRAFT_INDEX_LIMIT 个。
 */
function subSelectionText(sel) {
  var sub = sel && sel.sub
  if (!sub || typeof sub !== 'object') return null
  var type = String(sub.type || '')
  var obj = String(sub.object || '')
  var counts = sub.counts && typeof sub.counts === 'object' ? sub.counts : {}
  var more = sub.truncated === true
  if (type === 'MESH') {
    var v = Number(counts.vertices || 0),
      e = Number(counts.edges || 0),
      f = Number(counts.faces || 0)
    var text =
      'Blender 编辑模式（网格）「' + obj + '」：已选 ' + v + ' 顶点 / ' + e + ' 边 / ' + f + ' 面。'
    var idx = sub.indices && typeof sub.indices === 'object' ? sub.indices : {}
    var labels = { vertices: '顶点索引', edges: '边索引', faces: '面索引' }
    var parts = []
    for (var k in labels) {
      if (!Object.prototype.hasOwnProperty.call(labels, k)) continue
      var arr = Array.isArray(idx[k]) ? idx[k] : []
      if (!arr.length) continue
      var shown = arr.slice(0, SUB_DRAFT_INDEX_LIMIT).join(',')
      if (arr.length > SUB_DRAFT_INDEX_LIMIT || more) shown += '…'
      parts.push(labels[k] + '：' + shown)
    }
    if (parts.length) text += parts.join('；') + '。'
    return text + '用 bpy / BMesh 精确修改这些元素；用户说"这些点/线/面"时指它们。'
  }
  if (type === 'ARMATURE') {
    var bones = Array.isArray(sub.bones) ? sub.bones : []
    var boneCount = Number(counts.bones || bones.length)
    var head =
      'Blender 骨骼（骨架）「' +
      obj +
      '」' +
      (String(sub.mode || '') === 'POSE' ? '姿势模式' : '编辑模式') +
      '：已选 ' +
      boneCount +
      ' 根'
    if (bones.length) {
      head += '：' + bones.slice(0, SUB_DRAFT_INDEX_LIMIT).join('、')
      if (bones.length > SUB_DRAFT_INDEX_LIMIT || more) head += '…'
    }
    return (
      head +
      "。用 bpy.data.objects['" +
      obj +
      '\'].pose.bones[...] 精确定位；用户说"这些骨骼"时指它们。'
    )
  }
  if (type === 'CURVE' || type === 'LATTICE') {
    var pts = Array.isArray(sub.points) ? sub.points : []
    var pcount = Number(counts.points || pts.length)
    var label = type === 'CURVE' ? '曲线/曲面控制点' : '晶格控制点'
    var txt =
      'Blender ' + label + '「' + obj + '」：' + String(sub.mode || '') + '，已选 ' + pcount + ' 个'
    if (pts.length) {
      var sample = pts.slice(0, SUB_DRAFT_INDEX_LIMIT).map(function (p) {
        return Array.isArray(p) ? String(p[0]) + ':' + String(p[1]) : String(p)
      })
      txt += '：' + sample.join('、')
      if (pts.length > SUB_DRAFT_INDEX_LIMIT || more) txt += '…'
    }
    return txt + '。元素用 (spline_index, point_index) 定位；用户说"这些点"时指它们。'
  }
  if (type === 'OTHER') {
    return (
      'Blender ' +
      String(sub.mode || '编辑模式') +
      '（对象「' +
      obj +
      '」）：' +
      String(sub.note || '子元素暂未展开，请用 Python 读当前选择集') +
      '。'
    )
  }
  return null
}

/**
 * 把 addon 推来的 selection payload 折成一条草稿文本。
 * 空选中（names 为空）返回 null —— 调用方据此跳过插入。
 *
 * v2.3 两种 kind：
 *   · objects    —— 用户选中的对象；名单超过 SELECTION_DRAFT_NAME_LIMIT 时收敛成"前 N 件 + 共 M 件"；
 *   · collection —— 用户直接发的整个集合（大装配体）；给集合名 + 件数 + 前几个成员。
 */
function selectionMessageText(payload) {
  var sel = payload && payload.selection ? payload.selection : null
  if (!sel) return null
  var kind = sel.kind === 'collection' ? 'collection' : 'objects'
  var names = Array.isArray(sel.names)
    ? sel.names.filter(function (n) {
        return typeof n === 'string' && n.length > 0
      })
    : []
  var count = typeof sel.count === 'number' ? sel.count : names.length

  if (kind === 'collection') {
    var coll =
      typeof sel.collection === 'string' && sel.collection.length > 0 ? sel.collection : null
    if (!coll) return null
    var shown = names.slice(0, SELECTION_DRAFT_NAME_LIMIT)
    var head = 'Blender 集合：' + coll + '（' + count + ' 件'
    if (shown.length) {
      head += '，前 ' + shown.length + ' 件：' + shown.join('、')
      if (sel.truncated || count > shown.length || names.length > shown.length) head += '…'
    }
    head +=
      "）。集合成员用 bpy.data.collections['" +
      coll +
      '\'].objects 取；用户说"这个集合/这批"时指它。'
    return head
  }

  var subText = subSelectionText(sel)
  if (subText) return subText
  if (!names.length) return null
  var drawn = names.slice(0, SELECTION_DRAFT_NAME_LIMIT)
  var text = 'Blender 选中：' + drawn.join('、')
  if (sel.truncated || count > drawn.length || names.length > drawn.length) {
    text += '（共 ' + count + ' 件，只列前 ' + drawn.length + ' 件）'
  }
  text += '。'
  if (sel.active) text += '活动对象：' + sel.active + '。'
  if (sel.mode) text += '模式：' + sel.mode + '。'
  if (Array.isArray(sel.collections) && sel.collections.length && count > 1) {
    var summary = sel.collections.slice(0, 4).map(function (c) {
      return String(c.name) + '(' + Number(c.count || 0) + ')'
    })
    text += '涉及集合：' + summary.join('、') + '。'
  }
  return text + '用户说"这个/这些"时指它们；对象名在 bpy.data.objects 里可直接用。'
}

/**
 * 把选中写进当前会话草稿（**不自动发送**）。
 * 优先 inputActions.insertText（可追加），否则退回 SessionInput.setDraft（仅当草稿为空）。
 * 成功不弹提示（草稿文本可见）；失败由调用方用 notifyError 报 error 级 Toast。
 * @returns {Promise<{ok:boolean, how?:string, reason?:string, text?:string}>}
 */
async function applySelectionToDraft(deps, payload) {
  var text = selectionMessageText(payload)
  if (!text) return { ok: false, reason: '没有对象名可插入（空选中）' }
  var sessionId = deps && deps.sessionId
  var actions = deps && deps.inputActions
  var fallback = deps && deps.fallbackInput
  if (!sessionId) return { ok: false, reason: '未取得 sessionId —— 不能写入草稿', text: text }
  if (!actions && !fallback)
    return { ok: false, reason: '未取得 inputActions —— 无法写入草稿', text: text }
  if (actions) {
    var wrote = false
    for (var attempt = 0; attempt < 2 && !wrote; attempt++) {
      try {
        wrote = actions.insertText(text, actions.captureInsertion()) === true
      } catch (e) {
        wrote = false
      }
    }
    if (!wrote) return { ok: false, reason: '文本插入被拒（草稿正在变或已锁定）', text: text }
    return { ok: true, how: 'actions', text: text }
  }
  // 备用通道只有 setDraft（整体替换）→ 只在"读得到且为空"时才写，绝不覆盖用户内容
  var info = readDraftInfo(fallback)
  if (!info.readable) return { ok: false, reason: '备用通道读不到当前草稿', text: text }
  if (info.draft.length > 0)
    return { ok: false, reason: '草稿已有内容，备用通道不覆盖', text: text }
  try {
    fallback.setDraft(text)
  } catch (e) {
    return { ok: false, reason: '文本写入失败：' + errText(e), text: text }
  }
  return { ok: true, how: 'fallback', text: text }
}

/**
 * 造「Blender 选中 → 草稿」的无头桥组件。
 * 注册在 `conversation.input.dock`（session 作用域、常驻挂载、渲染 null）：
 * 面板收起来也照常接收 Blender 端按钮推来的选中。
 */
function makeSelectionBridge() {
  function BlenderSelectionBridge(props) {
    var p = props || {}
    var sessionId =
      p.sessionId !== undefined && p.sessionId !== null ? p.sessionId : p.blenderSessionId
    var inputActions = p.inputActions || null
    var fallbackInput = p.blenderInput || null
    var lastSeqRef = React.useRef(0)
    var busyRef = React.useRef(false)
    var failCountRef = React.useRef(0)
    var sessionRef = React.useRef(sessionId)
    var actionsRef = React.useRef(inputActions)
    var fallbackRef = React.useRef(fallbackInput)
    sessionRef.current = sessionId
    actionsRef.current = inputActions
    fallbackRef.current = fallbackInput

    React.useEffect(function () {
      var alive = true
      var timer = 0
      function schedule() {
        if (!alive) return
        timer = window.setTimeout(tick, SELECTION_POLL_MS)
      }
      async function tick() {
        try {
          // 不按页面可见性跳过：用户可能在 Blender 里点了按钮、DSH 标签页在后台；
          // 选中仍应进草稿（否则回到 DSH 时发现什么都没收到）。轮询本身很便宜（零 Blender 往返）。
          if (busyRef.current || !sessionRef.current) {
            schedule()
            return
          }
          var res = await fetchJSON(backend() + '/host/selection/latest', { cache: 'no-store' })
          var body = res && res.body
          if (alive && body && body.ok === true && body.unconsumed === true && body.selection) {
            var seq = Number(body.seq) || 0
            if (seq > lastSeqRef.current) {
              lastSeqRef.current = seq
              busyRef.current = true
              var out = { ok: false, reason: 'bridge_error' }
              try {
                out = await applySelectionToDraft(
                  {
                    sessionId: sessionRef.current,
                    inputActions: actionsRef.current,
                    fallbackInput: fallbackRef.current,
                  },
                  { selection: body.selection },
                )
              } catch (e) {
                out = { ok: false, reason: 'bridge_exception:' + errText(e) }
              }
              if (out.ok === true) {
                failCountRef.current = 0
                try {
                  var consumedOk = await postJSON(backend() + '/host/selection/consume', {
                    seq: seq,
                    ok: true,
                    how: out.how || 'actions',
                  })
                  void consumedOk
                } catch (e) {
                  /* 本地 lastSeq 已挡住重复插入，下次再消费 */
                }
                busyRef.current = false
              } else {
                // 插入失败：**不消费**，下一 tick 重试（会话/草稿锁常在几百 ms 内恢复）。
                // 连续失败 3 次才消费掉并在回执里记下原因，避免无限重试。
                failCountRef.current += 1
                if (failCountRef.current === 1) {
                  notifyError(
                    { fallbackInput: fallbackRef.current },
                    'Blender 选中未写入草稿：' + String(out.reason || 'unknown'),
                  )
                }
                if (failCountRef.current >= 3) {
                  try {
                    var consumedFail = await postJSON(backend() + '/host/selection/consume', {
                      seq: seq,
                      ok: false,
                      reason: String(out.reason || 'unknown'),
                    })
                    void consumedFail
                  } catch (e) {
                    /* ignore */
                  }
                  failCountRef.current = 0
                } else {
                  lastSeqRef.current = seq - 1 // 允许下一 tick 重试同一 seq
                }
                busyRef.current = false
              }
            }
          }
        } catch (e) {
          /* 静默：桥不能影响会话 */
        }
        schedule()
      }
      tick()
      return function () {
        alive = false
        if (timer) window.clearTimeout(timer)
      }
    }, [])
    return null
  }
  return BlenderSelectionBridge
}

module.exports = {
  subSelectionText: subSelectionText,
  selectionMessageText: selectionMessageText,
  applySelectionToDraft: applySelectionToDraft,
  makeSelectionBridge: makeSelectionBridge,
}
