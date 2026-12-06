'use strict'

/**
 * DSH 宿主的设计令牌（`--dsw-alias-*` 定义在 body 上、随明暗主题翻转，级联进面板）。
 * 宿主没有这些变量时用回退值 —— 面板在别的宿主 / 浏览器预览里也读得清。
 */
function tk(name, fallback) {
  return 'var(' + name + ', ' + fallback + ')'
}

/** 这套面板用到的令牌：文字 / 边框 / 卡片底 / 悬停底 / 强调色 / 错误色 / 圆角 / 等宽字体。 */
var T = {
  text: tk('--dsw-alias-label-primary', 'inherit'),
  muted: tk('--dsw-alias-label-secondary', 'inherit'),
  border: tk('--dsw-alias-border-l2', 'rgba(127,127,127,.3)'),
  card: tk('--dsw-alias-card-fill', 'rgba(127,127,127,.06)'),
  hover: tk('--dsw-alias-interactive-bg-hover', 'rgba(127,127,127,.12)'),
  onAccent: tk('--dsw-alias-label-primary-foreground', '#fff'),
  accent: tk('--dsw-alias-brand-primary-new-colorprimary-new-color', '#4C8DFF'),
  err: tk('--dsw-alias-state-error-primary', '#c0392b'),
  radius: tk('--dsw-radius-sm', '8px'),
  code: tk('--ds-font-family-code', 'ui-monospace, Consolas, monospace'),
}

function pillTone(token, fallback, tint) {
  return { color: tk(token, fallback), background: tint }
}

/**
 * 胶囊色调：状态色只上圆点和淡底，文字始终是正文色 ——
 * 宿主的绿 / 黄在浅色主题下做小字对比度不够，上圆点刚好。
 */
var PILL_TONE = {
  ok: pillTone('--dsw-alias-state-success-primary', '#22a35a', 'rgba(34,197,94,.13)'),
  warn: pillTone('--dsw-alias-state-warn-primary', '#d98a0b', 'rgba(245,158,11,.16)'),
  err: { color: T.err, background: 'rgba(236,19,19,.09)' },
  info: { color: T.accent, background: 'rgba(65,118,230,.12)' },
  idle: { color: tk('--dsw-alias-state-idle-primary', '#8a8f98'), background: T.hover },
}

/** 卡片（待批准 / 作业日志 / 运维区每一块共用）与「注意」底色（auto 横幅 / 二次确认说明共用）。 */
var PANEL_BOX = {
  marginTop: '8px',
  padding: '8px 10px',
  border: '1px solid ' + T.border,
  borderRadius: T.radius,
  background: T.card,
}
var PANEL_WARN_BOX = {
  marginTop: '4px',
  padding: '4px 8px',
  borderRadius: '6px',
  color: '#b26a00',
  background: 'rgba(245,158,11,.14)',
}

/**
 * 面板样式：全部内联、接宿主令牌（见 `T`）。写在这里而不是散在渲染函数里，
 * 是为了让「同一类东西长得一样」有一条能一眼看完的清单。
 */
var PANEL_STYLE = {
  root: {
    padding: '10px 12px',
    fontSize: '12px',
    lineHeight: '1.5',
    color: T.text,
    overflowY: 'auto',
    height: '100%',
  },
  head: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    cursor: 'pointer',
    flexWrap: 'wrap',
    marginBottom: '8px',
  },
  title: { fontWeight: 600, fontSize: '13px' },
  meta: { color: T.muted },
  toggle: { marginLeft: 'auto', color: T.muted, cursor: 'pointer' },
  auto: PANEL_WARN_BOX,
  err: { marginTop: '4px', color: T.err },
  alert: {
    marginTop: '6px',
    padding: '5px 8px',
    borderRadius: '6px',
    borderLeft: '3px solid transparent',
    wordBreak: 'break-word',
  },
  plain: { color: T.text },
  policy: {
    marginTop: '8px',
    display: 'flex',
    gap: '8px',
    alignItems: 'center',
    flexWrap: 'wrap',
  },
  policyLabel: { fontWeight: 600 },
  // 策略 / 调用统计的三态按钮：一条轨道 + 当前项高亮（分段控件）。
  radios: {
    display: 'inline-flex',
    gap: '2px',
    padding: '2px',
    borderRadius: T.radius,
    background: T.hover,
    border: '1px solid ' + T.border,
  },
  mode: {
    padding: '2px 8px',
    cursor: 'pointer',
    borderRadius: '6px',
    color: T.muted,
    background: 'transparent',
    border: '1px solid transparent',
  },
  modeActive: {
    padding: '2px 8px',
    cursor: 'pointer',
    fontWeight: 600,
    borderRadius: '6px',
    color: T.accent,
    background: 'rgba(65,118,230,.14)',
    border: '1px solid rgba(65,118,230,.4)',
  },
  locked: { color: '#b26a00' },
  confirm: PANEL_WARN_BOX,
  card: PANEL_BOX,
  cardTitle: { fontWeight: 600 },
  actions: { marginTop: '6px', display: 'flex', gap: '8px' },
  approve: {
    padding: '3px 12px',
    cursor: 'pointer',
    fontWeight: 600,
    borderRadius: '6px',
    color: T.onAccent,
    background: T.accent,
    border: '1px solid ' + T.accent,
  },
  deny: {
    padding: '3px 12px',
    cursor: 'pointer',
    borderRadius: '6px',
    color: 'inherit',
    background: 'transparent',
    border: '1px solid ' + T.border,
  },
  // 认领表 / 作业行：可折行的一行标签值，行间一条细线。
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px 8px',
    flexWrap: 'wrap',
    padding: '6px 0',
    marginTop: '6px',
    borderTop: '1px solid ' + T.border,
  },
  // 认领表的一行事实：一枚枚小标签（kind · status / owner / is_mine / 心跳 …）。
  cell: {
    whiteSpace: 'nowrap',
    color: T.muted,
    padding: '0 6px',
    borderRadius: '4px',
    background: T.hover,
    fontSize: '11px',
    lineHeight: '18px',
  },
  cellStrong: { whiteSpace: 'nowrap', fontWeight: 600 },
  states: { display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px' },
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '0 8px',
    borderRadius: '999px',
    fontSize: '11px',
    lineHeight: '18px',
    whiteSpace: 'nowrap',
  },
  dot: { width: '6px', height: '6px', borderRadius: '50%', background: 'currentColor' },
  drawer: {
    position: 'fixed',
    right: '16px',
    top: '72px',
    width: 'min(560px, 92vw)',
    maxHeight: '70vh',
    overflow: 'auto',
    background: tk('--dsw-alias-bg-layer-2', 'Canvas'),
    color: T.text,
    border: '1px solid ' + T.border,
    borderRadius: '10px',
    boxShadow: '0 8px 30px rgba(0,0,0,.25)',
    pointerEvents: 'auto',
    zIndex: 60,
    padding: '10px',
  },
  drawerHead: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' },
  close: { marginLeft: 'auto', padding: '2px 8px', cursor: 'pointer' },
  // 输入框上方的一行状态：有待批准时用强调色，平时灰字（入口仍可达，不占视觉重量）。
  chip: {
    alignSelf: 'flex-start',
    margin: '2px 0 0',
    padding: '1px 8px',
    fontSize: '11px',
    borderRadius: '999px',
    border: '1px solid rgba(65,118,230,.4)',
    background: 'rgba(65,118,230,.12)',
    color: T.accent,
    cursor: 'pointer',
  },
  chipDim: {
    alignSelf: 'flex-start',
    margin: '2px 0 0',
    padding: '1px 8px',
    fontSize: '11px',
    borderRadius: '999px',
    border: '1px solid ' + T.border,
    background: 'transparent',
    color: T.muted,
    cursor: 'pointer',
  },
  headerButton: { padding: '2px 8px', fontSize: '12px', cursor: 'pointer' },
  section: PANEL_BOX,
  sectionHead: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
  sectionTitle: { fontWeight: 600 },
  small: {
    padding: '2px 8px',
    fontSize: '11px',
    lineHeight: '16px',
    cursor: 'pointer',
    borderRadius: '6px',
    border: '1px solid ' + T.border,
    background: 'transparent',
    color: 'inherit',
  },
  warn: { color: '#b26a00' },
  kv: { display: 'flex', gap: '8px', marginTop: '3px' },
  kvKey: { flex: '0 0 64px', color: T.muted },
  // 普通文字行只在词边界断（长 URL / 路径用 mono，才允许任意位置断）。
  kvValue: { flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' },
  mono: { flex: '1 1 auto', minWidth: 0, wordBreak: 'break-all', fontFamily: T.code },
  pre: {
    marginTop: '4px',
    maxHeight: '220px',
    overflow: 'auto',
    padding: '6px 8px',
    fontFamily: T.code,
    fontSize: '11px',
    lineHeight: '1.35',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
    background: tk('--dsw-alias-bg-skeleton', 'rgba(127,127,127,.12)'),
    border: '1px solid ' + T.border,
    borderRadius: '6px',
  },
  inputRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
    marginTop: '6px',
  },
  input: {
    flex: '1 1 140px',
    minWidth: '120px',
    padding: '3px 8px',
    fontSize: '12px',
    borderRadius: '6px',
    border: '1px solid ' + tk('--dsw-alias-border-l3', 'rgba(127,127,127,.45)'),
    background: tk('--dsw-alias-bg-layer-1', 'transparent'),
    color: 'inherit',
  },
}

/** 状态胶囊：彩色圆点 + 一句状态。`tone` 不认识时按中性处理。 */
function pill(h, tone, text, key) {
  var known = !!PILL_TONE[tone]
  return h(
    'span',
    {
      key: key,
      'data-tone': known ? tone : 'idle',
      style: Object.assign({}, PANEL_STYLE.pill, known ? PILL_TONE[tone] : PILL_TONE.idle),
    },
    h('span', { style: PANEL_STYLE.dot }),
    h('span', { style: PANEL_STYLE.plain }, text),
  )
}

/** 提示块：左侧色条 + 同色淡底，正文色文字（取不到 / 诊断缺口 / 日志报错都用它）。 */
function alertBox(h, tone, text, key) {
  var t = PILL_TONE[tone] || PILL_TONE.idle
  return h(
    'div',
    {
      key: key,
      'data-alert': PILL_TONE[tone] ? tone : 'idle',
      style: Object.assign(
        {},
        PANEL_STYLE.alert,
        t,
        { borderLeftColor: t.color },
        PANEL_STYLE.plain,
      ),
    },
    text,
  )
}

/** 一行「标签 · 值」：标签定宽弱化，值可折行（长 URL / 路径不撑破侧栏）。 */
function kvRow(h, label, value, key, valueStyle) {
  return h(
    'div',
    { key: key, style: PANEL_STYLE.kv },
    h('span', { style: PANEL_STYLE.kvKey }, label),
    h('span', { style: valueStyle || PANEL_STYLE.kvValue }, value),
  )
}

/** 生成一个点击器：渲染树里不用写 IIFE（`caller(view.onCopy, text)`）。 */
function caller(fn, arg) {
  return function () {
    if (typeof fn === 'function') fn(arg)
  }
}

function hoverIn(ev) {
  var el = ev && ev.currentTarget
  if (el) el.style.background = T.hover
}
function hoverOut(ev) {
  var el = ev && ev.currentTarget
  if (el) el.style.background = ''
}

/**
 * 小按钮工厂：同一个样子；`busyLabel` 非空 = 置灰并换成进行中文案。
 * 悬停反馈走事件（面板只有内联样式、不注入 `<style>`：宿主的 CSP 不一定放行）。
 */
function buttonMaker(h) {
  return function (action, onClick, label, busyLabel, data) {
    var props = {
      type: 'button',
      disabled: !!busyLabel,
      style: PANEL_STYLE.small,
      onMouseEnter: hoverIn,
      onMouseLeave: hoverOut,
      onClick: onClick,
    }
    if (action) props['data-action'] = action
    return h('button', Object.assign(props, data || {}), busyLabel || label)
  }
}

/** 分段控件里的一项（策略 / 调用统计）：`kind` 同时是 key 前缀与 `data-*` 属性名。 */
function segButton(h, kind, value, active, disabled, onPick, label) {
  var props = {
    key: kind + '-' + value,
    type: 'button',
    'aria-pressed': active ? 'true' : 'false',
    disabled: disabled,
    style: active ? PANEL_STYLE.modeActive : PANEL_STYLE.mode,
    onClick: caller(onPick, value),
  }
  props['data-' + kind] = value
  return h('button', props, label)
}

module.exports = {
  tk: tk,
  T: T,
  pillTone: pillTone,
  PILL_TONE: PILL_TONE,
  PANEL_BOX: PANEL_BOX,
  PANEL_WARN_BOX: PANEL_WARN_BOX,
  PANEL_STYLE: PANEL_STYLE,
  pill: pill,
  alertBox: alertBox,
  kvRow: kvRow,
  caller: caller,
  buttonMaker: buttonMaker,
  hoverIn: hoverIn,
  hoverOut: hoverOut,
  segButton: segButton,
}
