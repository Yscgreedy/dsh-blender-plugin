'use strict'

/** Gateway 默认地址（契约 §2.4：Gateway 127.0.0.1:39877）。 */
var DEFAULT_BACKEND = 'http://127.0.0.1:39877'
/** localStorage 覆盖键（最高优先级的用户侧覆盖）。 */
var LS_BACKEND_KEY = 'dsh-blender-plugin:backend'
/** v2.3：Blender 原生选中轮询间隔（会话可见时才轮询）。 */
var SELECTION_POLL_MS = 100 // v2.6.1 性能实测：1200→100ms，端到端 p50 993→156ms（本机回环，见契约「选中轮询」）
/** v2.3：草稿文本里最多列多少个对象名（几百个零件时收敛成摘要，别刷屏）。 */
var SELECTION_DRAFT_NAME_LIMIT = 24
/** v2.4：子元素（顶点/边/面/骨骼）草稿里最多列多少个索引/名字。 */
var SUB_DRAFT_INDEX_LIMIT = 12

/** apply() 期间由 ctx 配置解析出的地址；backend() 在它之上叠 localStorage。 */
var configuredBackend = DEFAULT_BACKEND

function getConfiguredBackend() {
  return configuredBackend
}

function setConfiguredBackend(url) {
  configuredBackend = url
}

/** 去掉尾部斜杠（不用正则字面量，避免粗筛误伤）。 */
function stripTrailingSlashes(value) {
  var out = String(value === null || value === undefined ? '' : value)
  while (out.length > 0 && out.charAt(out.length - 1) === '/') out = out.slice(0, -1)
  return out
}

/**
 * 当前生效的后端地址。每次调用都重读 localStorage，所以用户在控制台里
 * `localStorage.setItem("dsh-blender-plugin:backend", "http://…")` 后立刻生效。
 */
function backend() {
  try {
    var v = window.localStorage.getItem(LS_BACKEND_KEY)
    if (v) return stripTrailingSlashes(v)
  } catch (e) {
    /* 隐私模式 / 无 localStorage → 退回配置值 */
  }
  return configuredBackend
}

/** 优先级：window.__DSH_BLENDER_BACKEND__ > ctx.config.{backend,host,blenderBackend} > 默认。 */
function resolveConfiguredBackend(ctx) {
  try {
    var g = window.__DSH_BLENDER_BACKEND__
    if (typeof g === 'string' && g) return stripTrailingSlashes(g)
  } catch (e) {
    /* ignore */
  }
  try {
    var c = ctx && ctx.config
    if (c) {
      if (typeof c.backend === 'string' && c.backend) return stripTrailingSlashes(c.backend)
      if (typeof c.host === 'string' && c.host) return stripTrailingSlashes(c.host)
      if (typeof c.blenderBackend === 'string' && c.blenderBackend)
        return stripTrailingSlashes(c.blenderBackend)
    }
  } catch (e) {
    /* ignore */
  }
  return DEFAULT_BACKEND
}

/** 任何值 → 可读错误文本（绝不抛）。 */
function errText(e) {
  if (e === null || e === undefined) return '未知错误'
  if (typeof e === 'string') return e
  if (e.message) return String(e.message)
  return String(e)
}

/** 夹到 [0,1]（契约 §1.5：坐标超出范围夹住）。 */
function clamp01(n) {
  if (!(typeof n === 'number') || n !== n) return 0
  if (n < 0) return 0
  if (n > 1) return 1
  return n
}

/** 取路径最后一段（面板里显示 .blend 文件名）。 */
function shortPath(p) {
  var s = String(p === null || p === undefined ? '' : p)
  var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return i >= 0 ? s.slice(i + 1) : s
}

/** Unix 秒 → 本地 HH:MM:SS。 */
function timeLabel(unixSec) {
  try {
    var d = new Date(unixSec * 1000)
    function two(n) {
      return n < 10 ? '0' + n : String(n)
    }
    return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds())
  } catch (e) {
    return ''
  }
}

/** source 字段 → 中文（契约 §1.2）。 */
function sourceLabel(src) {
  if (src === 'user') return '用户'
  if (src === 'auto') return '自动'
  if (src === 'model') return '模型'
  return '无'
}

/**
 * 从 ctx 上安全取一个服务：`ctx.get(name)` 是 cordis 的安全访问器
 * （`dsh-client-ui-conversation/lib/client.js:22945` 同款用法）；
 * 服务未挂载时返回 undefined 而不是抛。
 */
function serviceOf(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get(name)
    if (ctx) return ctx[name]
  } catch (e) {
    /* ignore */
  }
  return undefined
}

function msLabel(ms) {
  var n = Number(ms)
  if (!isFinite(n) || n < 0) return '-'
  if (n < 1000) return '<1s'
  var s = Math.round(n / 1000)
  if (s < 60) return s + 's'
  var m = Math.floor(s / 60)
  return m + 'm' + (s % 60 < 10 ? '0' : '') + (s % 60)
}

/**
 * 永不抛的 JSON 取回。失败一律折叠成 `{ ok:false, status, body:null, error }`，
 * 由调用方静默降级 —— 契约要求面板「fetch 失败必须静默降级」。
 * @returns {Promise<{ok:boolean,status:number,body:any,error:(string|null)}>}
 */
async function fetchJSON(url, init) {
  var res
  try {
    res = await window.fetch(url, init)
  } catch (e) {
    return { ok: false, status: 0, body: null, error: errText(e) }
  }
  var status = res && typeof res.status === 'number' ? res.status : 0
  var httpOk = !!(res && res.ok)
  var body
  try {
    body = await res.json()
  } catch (e) {
    body = null
  }
  return { ok: httpOk, status: status, body: body, error: null }
}

/** POST 一个小 JSON 体（自动带 content-type）。 */
function postJSON(url, payload) {
  return fetchJSON(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

/**
 * 读会话输入框当前草稿文本（备用通道用：绝不覆盖用户已写的内容）。
 * `SessionInput.state: SnapshotStore<InputState>`，`InputState.draft: string`
 * （`dsh-client-ui-conversation/lib/types/client/contract/input.d.ts:254-260`）。
 * @returns {{readable:boolean, draft:string}}
 */
function readDraftInfo(sessionInput) {
  try {
    var st = sessionInput && sessionInput.state
    if (st && typeof st.getSnapshot === 'function') {
      var snap = st.getSnapshot()
      if (snap && typeof snap.draft === 'string') return { readable: true, draft: snap.draft }
    }
  } catch (e) {
    /* ignore */
  }
  return { readable: false, draft: '' }
}

/**
 * 失败提示：用 error 级，DSH 会渲染成自动消失的 Toast（约 4 秒，无关闭按钮）；不可用则静默。
 * **不要用 info**：DSH 把 info 渲染成输入栏里的常驻 banner，没有清除接口，
 * 发送消息后也不会消失（v2.3 的“已接收 Blender 选中”因此变成永久横幅）。
 * 成功路径也不提示：草稿里出现文本本身就是反馈。
 */
function notifyError(deps, text) {
  try {
    var f = deps && deps.fallbackInput
    if (f && typeof f.notify === 'function') f.notify('error', text)
  } catch (e) {
    /* 静默 */
  }
}

module.exports = {
  DEFAULT_BACKEND: DEFAULT_BACKEND,
  LS_BACKEND_KEY: LS_BACKEND_KEY,
  SELECTION_POLL_MS: SELECTION_POLL_MS,
  SELECTION_DRAFT_NAME_LIMIT: SELECTION_DRAFT_NAME_LIMIT,
  SUB_DRAFT_INDEX_LIMIT: SUB_DRAFT_INDEX_LIMIT,
  getConfiguredBackend: getConfiguredBackend,
  setConfiguredBackend: setConfiguredBackend,
  stripTrailingSlashes: stripTrailingSlashes,
  backend: backend,
  resolveConfiguredBackend: resolveConfiguredBackend,
  errText: errText,
  clamp01: clamp01,
  shortPath: shortPath,
  timeLabel: timeLabel,
  sourceLabel: sourceLabel,
  serviceOf: serviceOf,
  msLabel: msLabel,
  fetchJSON: fetchJSON,
  postJSON: postJSON,
  readDraftInfo: readDraftInfo,
  notifyError: notifyError,
}
