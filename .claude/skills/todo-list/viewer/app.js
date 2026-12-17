// The viewer page and workflow builder. Every node is built with createElement(NS) and textContent:
// plan text is written by a model or typed by the person and is never put into the page as markup.
// The chain layout loads on its own: a viewer server older than the Chain view answers 404 for this
// file, and a static import would stop the whole page. Until it loads, the Chain control stays hidden.
let chainLayout = null
let CHAIN_PAD = 0
import('/chain-layout.mjs')
  .then(module => {
    chainLayout = module
    CHAIN_PAD = module.CHAIN_PAD
    render()
  })
  .catch(() => {})
// The shortcuts and the help panel load the same way: until keys.mjs loads, or on a server that does not
// have it, the page works without them.
let keys = null
let IS_MAC = false
import('/keys.mjs')
  .then(module => {
    keys = module
    IS_MAC = module.isMacPlatform(navigator.userAgentData?.platform ?? navigator.platform ?? '')
    mountHelp()
  })
  .catch(() => {})
// Pan limits load the same way: without bounds.mjs the canvas pans freely, as before.
let clampView = view => view
import('/bounds.mjs')
  .then(module => {
    clampView = module.clampView
    // A view applied before the module loaded was not clamped: pull it in now.
    if (chainShown) {
      if (chainViews.has(chainViewKey)) applyChainView(chainViews.get(chainViewKey))
    } else if (chart !== null && views.has(chart.view.sessionId)) applyView(views.get(chart.view.sessionId))
  })
  .catch(() => {})
import { BAR_HEIGHT, dropTargetAt, edgePath, GROUP_GLYPH_W, GROUP_HEADER, GROUP_PAD, layoutPlan, LINE_HEIGHT, OWNER_LABEL_FONT, PAD_X_LEFT, PAD_X_RIGHT, PAD_Y, planOrder, truncate, wheelAction } from '/layout.mjs'
import {
  addAfterOp,
  addChildOp,
  applyOps,
  depthOf,
  dropOp,
  duplicateOps,
  firstStepOp,
  fitsLimits,
  idSource,
  indentOp,
  insertAtOp,
  inverseBatch,
  matchCreated,
  MAX_DEPTH,
  MAX_NODES,
  MAX_OPS,
  outdentOp,
  pasteOps,
  positionOf,
  rankCreated,
  remapOps,
  removedGroups,
  restorePairs,
  sortedKids,
  specCount,
  specOf,
  topmostIds,
} from '/ops.mjs'
import { defaultSession, listedSessions, resumeCommand, sessionColor, sessionLabel, sessionLink, shortId } from '/sessions.mjs'

const SVG_NS = 'http://www.w3.org/2000/svg'
const MIN_ZOOM = 0.2
const MAX_ZOOM = 3
const FIT_PADDING = 32
const FIT_MIN = 0.8
const FIT_MAX = 1
const FIT_BUTTON_MIN = 0.3
const RECONNECT_MS = 2000
const TICK_MS = 30000
const DRAG_START_PX = 5
const TYPE_IDLE_MS = 600
const SETTLE_AFTER_ACK_MS = 3000
const GIVE_UP_MS = 30000
const WAIT_FOR_ID_MS = 10000
const HIDE_ACTIONS_MS = 220

// Session colours come in a light and a dark variant; they follow the OS scheme.
const darkScheme = window.matchMedia('(prefers-color-scheme: dark)')
const colorOf = sessionId => sessionColor(sessionId, darkScheme.matches)

const appEl = document.getElementById('app')
const listEl = document.getElementById('list')
const headEl = document.getElementById('head')
const chartEl = document.getElementById('chart')
const inspectorEl = document.getElementById('inspector')
const composerEl = document.getElementById('composer')

const LOCKED_TEXT = 'Open the viewer with /todo web in Claude Code.'
const STATE_LABELS = { live: 'Live', inactive: 'Inactive', ended: 'Ended' }
const STATE_ORDER = { live: 0, inactive: 1, ended: 2 }
const STATUS_LABELS = { pending: 'Pending', in_progress: 'In progress', completed: 'Done', blocked: 'Blocked', skipped: 'Skipped' }
const OWNER_CHOICES = [
  ['claude', 'Claude'],
  ['user', 'You'],
  ['both', 'Both'],
]

let sessions = []
// The JSON of the session drawn in the chart, so an update that changes nothing redraws nothing.
let drawnJson = null
let drawnId = null
let dragging = false
let redrawAfterDrag = false
// The pan and zoom of each session, so an update keeps where the person was looking.
const views = new Map()
// Sessions the person has panned or zoomed since the last fit: a resize refits only the others.
const touched = new Set()
let svgEl = null
let viewportEl = null
let zoomByCurrent = null
let currentFit = null
// What the chart was drawn from: the displayed plan, its layout and the boxes by id.
let chart = null
let selectedId = null
// Every selected step; `selectedId` is the primary one that drives the inspector.
let selectedIds = new Set()
let confirmMany = false
// Set when the delete question first shows, so later redraws of the bar never pull focus to it.
let focusConfirm = false
// The open in-place title editor, and a step to open it on once the chart that holds it is drawn.
let editing = null
let pendingEdit = null
let selBarEl = null
// Step specs from the last copy; the page keeps nothing else.
let clipboard = []
let inspectorKey = ''
let headRefs = null
let headKey = ''
let saveLineEl = null
let inspectorSync = null
let tmpCounter = 0

const makeId = () => {
  tmpCounter += 1

  return `tmp:${tmpCounter}`
}
const isTmp = id => typeof id === 'string' && id.startsWith('tmp:')
const sleep = ms => new Promise(done => setTimeout(done, ms))

const el = (tag, className, text) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text

  return node
}

const button = (label, className, onClick) => {
  const node = el('button', className, label)
  node.type = 'button'
  if (onClick) node.addEventListener('click', onClick)

  return node
}

const svg = (tag, attrs = {}, text) => {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value))
  if (text !== undefined) node.textContent = text

  return node
}

const measureContext = document.createElement('canvas').getContext('2d')
const fontFamily = getComputedStyle(document.body).fontFamily
// The wrap must match the text drawn, so it measures at the drawn size.
const measure = text => {
  measureContext.font = `500 13px ${fontFamily}`

  return measureContext.measureText(text).width
}

const relativeTime = (then, now) => {
  const seconds = Math.max(0, Math.round((now - then) / 1000))
  if (seconds < 45) return 'just now'
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`

  return `${Math.round(seconds / 86400)}d ago`
}

// Leaves only, as in the terminal status line; a skipped step does not count against the total.
const progressOf = session => {
  const nodes = session.plan.nodes
  const parents = new Set(nodes.map(node => node.parentId))
  const leaves = nodes.filter(node => !parents.has(node.id) && node.status !== 'skipped')

  return { done: leaves.filter(node => node.status === 'completed').length, total: leaves.length }
}

const activityText = session => {
  if (session.state === 'ended') return 'Session ended'
  if (session.state === 'inactive') return `Inactive: no update for ${relativeTime(session.updatedAt, Date.now()).replace(' ago', '')}`
  const { phase, tool, detail, subagents } = session.activity
  const extra = subagents.length > 0 ? ` (${subagents.length} subagent${subagents.length === 1 ? '' : 's'})` : ''
  const labels = {
    idle: 'Idle',
    working: 'Working',
    tool: `Running ${tool ?? 'a tool'}`,
    permission: 'Waiting for permission',
    question: 'Waiting for your answer',
    compacting: 'Compacting the conversation',
    interrupted: 'Interrupted',
    error: detail ? `Error: ${detail}` : 'Error',
  }

  return `${labels[phase] ?? 'Working'}${extra}`
}

// Live first, then inactive, then ended; each by start time, so a row does not move when its plan updates.
const sorted = list =>
  [...list].sort((a, b) => (STATE_ORDER[a.state] ?? 3) - (STATE_ORDER[b.state] ?? 3) || b.startedAt - a.startedAt)

const hashId = () => {
  try {
    return decodeURIComponent(location.hash.slice(1))
  } catch {
    return ''
  }
}

// The session in the hash. With no hash the first live one is selected and written into the hash at
// once, so a later update never switches the chart. A hash that names nothing falls back to the first
// live one without being overwritten. With nothing live and no hash, nothing is selected: inactive and
// ended sessions are drawn only when the person picks one.
const selectedSession = () => {
  const wanted = hashId()
  const found = sessions.find(session => session.sessionId === wanted)
  if (found) return found
  const first = defaultSession(sessions)
  if (first && location.hash === '') history.replaceState(null, '', `#${encodeURIComponent(first.sessionId)}`)

  return first
}

// Inactive and ended sessions are hidden from the list until the person opens them with the toggle.
// Kept for the page's life only, so every new page starts with only the live sessions.
let showInactive = false
const listed = () => listedSessions(sessions, showInactive, selectedSession()?.sessionId ?? '')

// ---- edits: what the person changed and the server has not shown back yet

const edits = new Map()
const editsOf = id => {
  if (!edits.has(id)) {
    edits.set(id, { pending: [], undo: [], redo: [], idMap: new Map(), saved: null, notice: '', chain: Promise.resolve() })
  }

  return edits.get(id)
}

const rawOf = id => sessions.find(session => session.sessionId === id)

// The session as the person should see it: the server's plan with their unconfirmed edits on top.
const displayOf = session => {
  const state = editsOf(session.sessionId)
  if (state.pending.length === 0) return session
  let plan = session.plan
  for (const entry of state.pending) plan = applyOps(plan, entry.ops, idSource(entry.ids, makeId)).plan

  return { ...session, plan }
}

const editable = view => view.canEdit === true

const realId = (state, id) => (state.idMap.has(id) ? state.idMap.get(id) : id)

let csrfToken = null
const csrf = async force => {
  if (csrfToken !== null && !force) return csrfToken
  const response = await fetch('/api/csrf')
  if (!response.ok) throw new Error('Open the viewer with /todo web again')
  csrfToken = (await response.json()).token

  return csrfToken
}

const idsIn = ops => ops.flatMap(op => [op.id, op.parent].filter(isTmp))

// A batch that brought steps back by undo and then failed: the old ids must not keep pointing at
// temporary ids that will never be saved, or a later redo waits for them and fails.
const dropRestore = (state, entry) => {
  for (const item of entry.restoreOf) if (state.idMap.get(item.oldId) === item.tmpId) state.idMap.delete(item.oldId)
}

const failEntry = (state, entry, message) => {
  dropRestore(state, entry)
  state.pending = state.pending.filter(item => item !== entry)
  state.saved = { error: message }
  state.notice = `Not saved: ${message}`
  entry.onFail?.()
  renderAll()
}

// Sends one batch. A step the page just made has a temporary id until the server shows it back, so a
// batch that names one waits for that.
const postEntry = async (sessionId, entry) => {
  const state = editsOf(sessionId)
  if (!state.pending.includes(entry)) return
  const waitUntil = Date.now() + WAIT_FOR_ID_MS
  while (idsIn(entry.ops).some(id => !state.idMap.has(id)) && Date.now() < waitUntil && state.pending.includes(entry)) await sleep(150)
  if (!state.pending.includes(entry)) return
  if (idsIn(entry.ops).some(id => !state.idMap.has(id))) return failEntry(state, entry, 'The step it belongs to was not saved')
  const body = JSON.stringify({ baseRev: entry.baseRev, ops: remapOps(entry.ops, state.idMap) })
  const attempt = async force => {
    const token = await csrf(force)

    return fetch(`/api/sessions/${encodeURIComponent(sessionId)}/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TLV-CSRF': token },
      body,
    })
  }
  try {
    let response = await attempt(false)
    if (response.status === 403) response = await attempt(true)
    const reply = await response.json().catch(() => ({}))
    if (response.status === 429) return failEntry(state, entry, 'Claude Code has not picked up your edits; is the session still running?')
    if (response.status !== 202) return failEntry(state, entry, reply.error ?? `The viewer answered ${response.status}`)
    entry.seq = reply.seq
    entry.postedAt = Date.now()
    reconcile(sessionId)
    renderAll()
  } catch (error) {
    return failEntry(state, entry, error instanceof Error && error.message ? error.message : 'Could not reach the viewer')
  }

  return undefined
}

// Applies a batch on the page at once and queues it for the server. `record` says how it joins the
// undo history: 'edit' (new work, clears redo), 'redo' (keeps redo) or false (not recorded).
const perform = (view, ops, { record = 'edit', onFail, restoreGroups } = {}) => {
  if (!editable(view) || ops.length === 0) return null
  const sessionId = view.sessionId
  const state = editsOf(sessionId)
  const raw = rawOf(sessionId)
  const shown = displayOf(raw)
  const entry = {
    ops,
    ids: [],
    seq: null,
    at: Date.now(),
    postedAt: 0,
    ackedAt: 0,
    baseRev: raw.plan.rev ?? 0,
    beforeIds: new Set(raw.plan.nodes.map(node => node.id)),
    created: [],
    restoreOf: [],
    onFail,
  }
  const applied = applyOps(shown.plan, ops, idSource(entry.ids, makeId))
  entry.created = rankCreated(applied.plan, applied.created)
  // Steps this batch brings back for an undone remove: old id to the temporary id of the restored step.
  if (restoreGroups) entry.restoreOf = restorePairs(restoreGroups, applied.created)
  // Until the server answers, the old id points at the temporary one, so a redo right away still
  // finds the step; settle then points it at the real id. An old id that is itself temporary is
  // left alone: mapping it would let a batch waiting for that id's real value post too early.
  for (const item of entry.restoreOf) if (!isTmp(item.oldId)) state.idMap.set(item.oldId, item.tmpId)
  if (record) {
    const inverse = inverseBatch(shown.plan, ops, idSource(entry.ids, makeId))
    // removed is read now: once the batch is shown, the removed steps are gone from the plan.
    if (inverse !== null) state.undo.push({ forward: ops, inverse, removed: removedGroups(shown.plan, ops) })
    if (record === 'edit') state.redo = []
  }
  state.pending.push(entry)
  state.notice = ''
  state.saved = null
  state.chain = state.chain.then(() => postEntry(sessionId, entry))
  renderAll()

  return entry
}

// Drops pending batches the server has answered, and learns the real ids of steps the page added.
const settle = (state, entry, raw) => {
  state.pending = state.pending.filter(item => item !== entry)
  const expected = entry.created.map(item => ({ id: item.id, parentId: item.parentId, title: item.title, rank: item.rank }))
  const found = matchCreated(entry.beforeIds, raw.plan.nodes, expected, state.idMap)
  // A step brought back by undo has a new id: later edits that named the old one follow it.
  for (const item of entry.restoreOf) {
    const match = found.find(([from]) => from === item.tmpId)
    if (match) state.idMap.set(item.oldId, match[1])
  }
  for (const [from, to] of found) {
    state.idMap.set(from, to)
    if (selectedIds.delete(from)) selectedIds.add(to)
    if (selectedId === from) {
      selectedId = to
      inspectorKey = inspectorKey.replace(`:${from}:`, `:${to}:`)
    }
  }
}

// Matches the server's answers to the pending batches. True when something changed.
const reconcile = sessionId => {
  const raw = rawOf(sessionId)
  const state = editsOf(sessionId)
  if (raw === undefined || state.pending.length === 0) return false
  const now = Date.now()
  let changed = false
  for (const entry of [...state.pending]) {
    if (entry.seq === null) {
      if (now - entry.at > GIVE_UP_MS) failEntry(state, entry, 'The viewer did not answer')
      continue
    }
    const result = (raw.acks ?? []).find(item => item.seq === entry.seq) ?? (raw.lastAck?.seq === entry.seq ? raw.lastAck : undefined)
    if (result === undefined) {
      if (now - entry.postedAt > GIVE_UP_MS) {
        dropRestore(state, entry)
        state.pending = state.pending.filter(item => item !== entry)
        state.notice = 'Not saved: Claude Code has not picked up the change yet. Is the session still open?'
        state.saved = { error: 'Claude Code did not respond' }
        changed = true
      }
      continue
    }
    if (!result.ok) {
      dropRestore(state, entry)
      state.pending = state.pending.filter(item => item !== entry)
      state.saved = { error: result.error ?? 'Rejected' }
      state.notice = `Not saved: ${result.error ?? 'Rejected'}`
      entry.onFail?.()
      changed = true
      continue
    }
    entry.ackedAt ||= now
    if ((raw.plan.rev ?? 0) > entry.baseRev || now - entry.ackedAt > SETTLE_AFTER_ACK_MS) {
      settle(state, entry, raw)
      state.saved = result.warning ? { ok: true, warning: result.warning } : { ok: true }
      if (result.warning) state.notice = `Note: ${result.warning}`
      changed = true
    }
  }

  return changed
}

const undo = view => {
  const state = editsOf(view.sessionId)
  const item = state.undo.pop()
  if (item === undefined) return
  const ops = remapOps(item.inverse, state.idMap)
  // A step brought back by undo gets a new id; later edits that named the old one follow it.
  state.redo.push({ forward: item.forward })
  perform(view, ops, { record: false, restoreGroups: item.removed })
}

const redo = view => {
  const state = editsOf(view.sessionId)
  const item = state.redo.pop()
  if (item === undefined) return
  perform(view, remapOps(item.forward, state.idMap), { record: 'redo' })
}

// ---- chart drawing

const ICONS = {
  after: 'M8 3.5v9 M3.5 8h9',
  child: 'M4 3.5v6h7 M8.5 6.5l3 3-3 3',
  remove: 'M4.5 4.5l7 7 M11.5 4.5l-7 7',
  zoomIn: 'M8 3.5v9 M3.5 8h9',
  zoomOut: 'M3.5 8h9',
  fit: 'M3 6V3h3 M10 3h3v3 M13 10v3h-3 M6 13H3v-3',
  trash: 'M3.5 4.5h9 M6.5 4.5V3h3v1.5 M5 4.5l.5 8.5h5l.5-8.5',
  send: 'M8 12.5V3.5 M4 7.5l4-4 4 4',
  check: 'M2.5 6.5l2.5 2.5 4.5-5',
  settings: 'M3 5h6 M12 5h1 M3 11h1 M7 11h6 M10.5 3.5v3 M5.5 9.5v3',
  help: 'M6 6.2a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.6 M8 11.8v.4',
  link: 'M7 9a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.8.8 M9 7a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.8-.8',
}
const ACTION_SIZE = 24
const ACTION_GAP = 0

// A small stroked icon; the stroke colour and width come from CSS (.icon).
const iconSvg = (d, { size = 16, box = 16, className = 'icon' } = {}) => {
  const node = svg('svg', { class: className, width: size, height: size, viewBox: `0 0 ${box} ${box}`, 'aria-hidden': 'true', focusable: 'false' })
  node.append(svg('path', { d }))

  return node
}

const iconButton = (d, label, className, onClick) => {
  const node = button('', className, onClick)
  node.setAttribute('aria-label', label)
  node.title = label
  node.append(iconSvg(d))

  return node
}

// Room under the chart for the message composer.
const COMPOSER_RESERVE = 72

// The part of the canvas the drawing may fill: FIT_PADDING in from every edge, and clear of the composer.
const canvasArea = () => {
  const { width, height } = chartEl.getBoundingClientRect()

  return {
    left: FIT_PADDING,
    width: width - FIT_PADDING * 2,
    height,
    top: FIT_PADDING,
    bottom: height - FIT_PADDING - (composerEl.hidden ? 0 : COMPOSER_RESERVE),
  }
}

// The one place a pan or zoom lands: the view is clamped so the frame cannot leave the canvas, and the
// clamped value is stored so a drag past the limit does not go dead.
const applyView = view => {
  // A pan or zoom moves the boxes under the editor: save what was typed.
  if (editing !== null) closeEditor(true)
  const next = chart === null ? view : clampView(view, chart.layout, canvasArea())
  if (chart !== null) views.set(chart.view.sessionId, next)
  viewportEl?.setAttribute('transform', `translate(${next.x} ${next.y}) scale(${next.k})`)
  placeSelBar()
}

// The room a plan is laid out for: the canvas as fitView fills it, measured as if the inspector were
// closed, so opening it does not re-wrap the columns and move steps under the cursor.
const planRoom = () => {
  const { width, height } = chartEl.getBoundingClientRect()
  // A narrow window lays the inspector over the canvas (position: fixed) rather than beside it.
  const beside = !inspectorEl.hidden && getComputedStyle(inspectorEl).position !== 'fixed'
  const inspector = beside ? inspectorEl.getBoundingClientRect().width : 0

  return { width: width + inspector - FIT_PADDING * 2, height: height - FIT_PADDING * 2 - (composerEl.hidden ? 0 : COMPOSER_RESERVE) }
}

// The column breaks each session's plan was last drawn with: a saved view is kept only while they hold.
const drawnBreaks = new Map()

// Scales the chart to fill the canvas with FIT_PADDING around it, never past 1x or under `floor` (FIT_MIN by default).
const fitView = (layout, sessionId, floor = FIT_MIN) => {
  const { width, height } = chartEl.getBoundingClientRect()
  const usable = height - FIT_PADDING * 2 - (composerEl.hidden ? 0 : COMPOSER_RESERVE)
  const fill = Math.min((width - FIT_PADDING * 2) / layout.width, usable / layout.height)
  const k = Math.min(FIT_MAX, Math.max(floor, fill))
  const y = layout.height * k <= usable ? FIT_PADDING + (usable - layout.height * k) / 2 : FIT_PADDING
  const next = { k, x: (width - layout.width * k) / 2, y }
  views.set(sessionId, next)
  touched.delete(sessionId)
  applyView(next)
}

// The status glyph, drawn at the origin and moved to (cx, cy); `radius` scales it (6.5 is full size).
const drawGlyph = (status, cx, cy, radius = 6.5) => {
  const g = svg('g', { class: `glyph ${status}`, transform: `translate(${cx} ${cy}) scale(${radius / 6.5})` })
  if (status === 'in_progress') {
    g.append(svg('circle', { class: 'g-track', r: 6.5 }))
    const spin = svg('g', { class: 'spin' })
    spin.style.transformOrigin = '0px 0px'
    spin.append(svg('path', { class: 'g-arc', d: 'M0 -6.5 A6.5 6.5 0 0 1 6.5 0' }))
    g.append(spin)
  } else if (status === 'completed') {
    g.append(svg('circle', { class: 'g-done', r: 7 }), svg('path', { class: 'g-check', d: 'M-3 0 l2.2 2.2 l4 -4.4' }))
  } else if (status === 'blocked') {
    g.append(svg('circle', { class: 'g-block', r: 7 }), svg('path', { class: 'g-bang', d: 'M0 -3.5 v4' }), svg('circle', { class: 'g-dot', cx: 0, cy: 3, r: 0.9 }))
  } else if (status === 'skipped') {
    g.append(svg('circle', { class: 'g-skip', r: 6.5, 'stroke-dasharray': '2 2.2' }), svg('path', { class: 'g-slash', d: 'M-3 3 l6 -6' }))
  } else {
    g.append(svg('circle', { class: 'g-open', r: 6.5 }))
  }

  return g
}

const nodeClasses = (node, base) => {
  const owner = node.owner === 'user' || node.owner === 'both' ? ` owner-${node.owner}` : ''

  return `${base} ${node.status}${owner}${selectedIds.has(node.id) ? ' selected' : ''}`
}

// A small diamond: Claude added this step after the plan was approved.
const addedMarker = (cx, cy) => {
  const marker = svg('path', { class: 'added', d: `M${cx} ${cy - 4} l4 4 l-4 4 l-4 -4 z` })
  marker.append(svg('title', {}, 'Added by Claude after approval'))

  return marker
}

const editedMarker = (cx, cy) => {
  const dot = svg('circle', { class: 'edited', cx, cy, r: 3 })
  dot.append(svg('title', {}, 'Edited by you'))

  return dot
}

const measureTag = text => {
  measureContext.font = `600 ${OWNER_LABEL_FONT}px ${fontFamily}`

  return measureContext.measureText(text).width
}

const drawStep = (box, node) => {
  const group = svg('g', { class: nodeClasses(node, 'step'), 'data-id': node.id })
  group.append(svg('rect', { class: 'ring', x: box.x - 3, y: box.y - 3, width: box.w + 6, height: box.h + 6, rx: 11 }))
  group.append(svg('rect', { class: 'body', x: box.x, y: box.y, width: box.w, height: box.h, rx: 8 }))
  if (node.status === 'in_progress') group.append(svg('rect', { class: 'tint', x: box.x, y: box.y, width: box.w, height: box.h, rx: 8 }))
  group.append(drawGlyph(node.status, box.x + 18, box.y + PAD_Y + 9))
  box.titleLines.forEach((line, i) => {
    group.append(svg('text', { class: 'title', x: box.x + PAD_X_LEFT, y: box.y + PAD_Y + LINE_HEIGHT * (i + 0.8) }, line))
  })
  box.subLines.forEach((line, i) => {
    const y = box.y + PAD_Y + 3 + LINE_HEIGHT * (box.titleLines.length + i + 0.8)
    group.append(svg('text', { class: 'sub', x: box.x + PAD_X_LEFT, y }, line))
  })
  if (box.ownerLabel) {
    const tagY = box.y + box.h - PAD_Y - 18
    group.append(svg('rect', { class: 'tag', x: box.x + PAD_X_LEFT, y: tagY, width: Math.ceil(measureTag(box.ownerLabel)) + 12, height: 18, rx: 4 }))
    group.append(svg('text', { class: 'owner-label', x: box.x + PAD_X_LEFT + 6, y: tagY + 12.5, 'font-size': OWNER_LABEL_FONT }, box.ownerLabel))
  }
  if (node.editedBy === 'user') group.append(editedMarker(box.x + box.w - 10, box.y + 10))
  if (node.addedAfterApproval) group.append(addedMarker(box.x + box.w - 10, box.y + box.h - 10))

  return group
}

const drawGroup = (box, node) => {
  const group = svg('g', { class: nodeClasses(node ?? { status: 'pending', id: '' }, 'group'), 'data-id': node ? node.id : '' })
  group.append(svg('rect', { class: 'ring', x: box.x - 3, y: box.y - 3, width: box.w + 6, height: box.h + 6, rx: 15 }))
  group.append(svg('rect', { class: 'body', x: box.x, y: box.y, width: box.w, height: box.h, rx: 12, 'fill-opacity': 0.55 }))
  group.append(svg('rect', { class: 'hit', x: box.x, y: box.y, width: box.w, height: GROUP_HEADER }))
  const baseline = box.y + GROUP_HEADER - 12
  group.append(drawGlyph(node ? node.status : 'pending', box.x + GROUP_PAD + 7, box.y + GROUP_HEADER - 17, 5.5))
  group.append(svg('text', { class: 'group-title', x: box.x + GROUP_PAD + GROUP_GLYPH_W, y: baseline }, box.titleLines[0]))
  if (box.ownerLabel) group.append(svg('text', { class: 'owner-label', x: box.x + box.w - GROUP_PAD, y: baseline, 'text-anchor': 'end', 'font-size': OWNER_LABEL_FONT }, box.ownerLabel))
  if (node && node.editedBy === 'user') group.append(editedMarker(box.x + box.w - 10, box.y + 10))
  if (node && node.addedAfterApproval) group.append(addedMarker(box.x + box.w - 10, box.y + 22))

  return group
}

const actionButton = (index, name, label, onClick) => {
  const group = svg('g', { class: `act act-${name}`, role: 'button', tabindex: -1, 'aria-label': label, transform: `translate(${index * (ACTION_SIZE + ACTION_GAP)} 0)` })
  group.append(svg('title', {}, label))
  group.append(svg('rect', { width: ACTION_SIZE, height: ACTION_SIZE, rx: 6 }))
  group.append(svg('path', { d: ICONS[name], transform: 'translate(4 4)' }))
  group.addEventListener('click', event => {
    event.stopPropagation()
    onClick()
  })

  return group
}

const applySelectionClasses = () => {
  for (const node of chartEl.querySelectorAll('[data-id]')) node.classList.toggle('selected', node.dataset.id !== '' && selectedIds.has(node.dataset.id))
}

const selectMany = (ids, primary = ids[ids.length - 1] ?? null) => {
  selectedIds = new Set(ids)
  selectedId = primary
  confirmMany = false
  applySelectionClasses()
  renderInspector()
  updateSelBar()
}

const selectNode = id => selectMany(id === null ? [] : [id], id)

const toggleSelect = id => {
  const ids = new Set(selectedIds)
  if (ids.delete(id)) selectMany([...ids], selectedId === id ? ([...ids].pop() ?? null) : selectedId)
  else selectMany([...ids, id], id)
}

// The selected steps that are in the chart now, as the chart names them.
const liveSelection = () => {
  if (chart === null) return []
  const state = editsOf(chart.view.sessionId)

  return [...selectedIds].map(id => (chart.byId.has(id) ? id : realId(state, id))).filter(id => chart.byId.has(id))
}

// Ops are built from the drawn plan; a step the server has since named is swapped to its real id.
const mapped = (view, ops) => remapOps(ops, editsOf(view.sessionId).idMap)

const neighbourOf = (plan, id) => {
  const at = positionOf(plan.nodes, id)
  if (at === null) return null
  const siblings = sortedKids(plan.nodes, at.parent).filter(node => node.id !== id)

  return siblings[at.index]?.id ?? siblings[at.index - 1]?.id ?? at.parent
}

const addAndEdit = (view, op) => {
  const entry = op && perform(view, [op])
  if (entry) {
    selectNode(entry.created[0].id)
    requestEdit(entry.created[0].id)
  }
}

const addAfter = (view, id) => addAndEdit(view, addAfterOp(view.plan, id))

const addChild = (view, id) => addAndEdit(view, addChildOp(view.plan, id))

const removeNode = (view, id) => {
  const next = neighbourOf(view.plan, id)
  perform(view, mapped(view, [{ op: 'remove', id }]))
  selectNode(next)
}

const hasKids = (plan, id) => plan.nodes.some(node => node.parentId === id)

// Removes the selection in one batch. Asks first when a step holds others; the question is in the
// selection bar, never a dialog.
const requestRemoveMany = view => {
  const ids = topmostIds(view.plan.nodes, liveSelection())
  if (ids.length === 0) return
  if (ids.some(id => hasKids(view.plan, id)) && !confirmMany) {
    confirmMany = true
    focusConfirm = true
    updateSelBar()

    return
  }
  confirmMany = false
  if (ids.length === 1) return removeNode(view, ids[0])
  perform(view, mapped(view, ids.map(id => ({ op: 'remove', id }))))
  selectNode(null)

  return undefined
}

const requestRemove = (view, id) => {
  if (!selectedIds.has(id)) selectMany([id], id)
  requestRemoveMany(view)
}

// The new steps an add batch made, one root per op (an op's children follow its root).
const createdRoots = (entry, ops) => {
  const roots = []
  let at = 0
  for (const op of ops) {
    const made = entry.created[at]
    if (made !== undefined) roots.push(made.id)
    at += specCount(op.node)
  }

  return roots
}

const addAndSelect = (view, ops) => {
  if (ops.length > 0 && !fitsLimits(view.plan, ops)) {
    editsOf(view.sessionId).notice = `Not added: a plan holds at most ${MAX_NODES} steps, and one change at most ${MAX_OPS} edits.`
    renderAll()

    return
  }
  const entry = ops.length > 0 ? perform(view, mapped(view, ops)) : null
  if (entry) selectMany(createdRoots(entry, ops))
}

const duplicateSelection = view => addAndSelect(view, duplicateOps(view.plan, liveSelection()))

const copySelection = view => {
  const ids = topmostIds(view.plan.nodes, liveSelection())
  if (ids.length === 0) return false
  clipboard = ids.map(id => specOf(view.plan.nodes, id))

  return true
}

const pasteClipboard = view => {
  const anchor = selectedId !== null && view.plan.nodes.some(node => node.id === selectedId) ? selectedId : null
  addAndSelect(view, pasteOps(view.plan, clipboard, anchor))
}

// ---- in-place title editor

const EDIT_MAX = 120

// Commits or drops what was typed and removes the editor. Redraws that arrived meanwhile are drawn now.
const closeEditor = (commit, refocus = false) => {
  const open = editing
  if (open === null) return
  editing = null
  const value = open.input.value.replace(/\s+/g, ' ').trim().slice(0, EDIT_MAX)
  open.input.remove()
  const redraw = redrawAfterDrag
  redrawAfterDrag = false
  const view = chart?.view
  if (commit && value !== '' && value !== open.original.replace(/\s+/g, ' ').trim() && view !== undefined && view.sessionId === open.sessionId) {
    perform(view, [{ op: 'update', id: realId(editsOf(view.sessionId), open.id), patch: { title: value } }])
  } else if (redraw) render()
  updateSelBar()
  if (refocus) svgEl?.focus({ preventScroll: true })
}

// A textarea over the box, at the box's screen rect and scaled with the zoom. `seed` replaces the title.
const openEditor = (id, seed) => {
  if (editing !== null) closeEditor(true)
  const view = chart?.view
  const box = chart?.boxes.get(id)
  const node = chart?.byId.get(id)
  const at = view === undefined ? undefined : views.get(view.sessionId)
  if (view === undefined || !editable(view) || box === undefined || node === undefined || at === undefined) return
  hideActions()
  const group = box.kind === 'group'
  const k = at.k
  const input = el('textarea', group ? 'inline-edit is-group' : 'inline-edit')
  input.rows = 1
  input.maxLength = EDIT_MAX
  input.spellcheck = false
  input.setAttribute('aria-label', 'Step title')
  const top = group ? GROUP_HEADER - 12 - LINE_HEIGHT * 0.8 : PAD_Y
  const left = group ? GROUP_PAD + GROUP_GLYPH_W : PAD_X_LEFT
  const set = (name, value) => input.style.setProperty(name, value)
  set('left', `${box.x * k + at.x}px`)
  set('top', `${box.y * k + at.y}px`)
  set('width', `${box.w * k}px`)
  set('height', `${(group ? GROUP_HEADER : box.h) * k}px`)
  set('padding', `${top * k}px ${(group ? GROUP_PAD : PAD_X_RIGHT) * k}px 0 ${left * k}px`)
  set('font-size', `${(group ? 12 : 13) * k}px`)
  set('line-height', `${LINE_HEIGHT * k}px`)
  set('border-radius', `${(group ? 12 : 8) * k}px`)
  input.value = seed ?? node.title
  input.addEventListener('keydown', event => {
    // Nothing typed here may reach the step shortcuts.
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      closeEditor(true, true)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      closeEditor(false, true)
    }
  })
  input.addEventListener('input', () => {
    input.value = input.value.replace(/[\r\n]+/g, ' ')
  })
  input.addEventListener('blur', () => closeEditor(true))
  chartEl.append(input)
  editing = { input, id, sessionId: view.sessionId, original: node.title }
  updateSelBar()
  input.focus()
  if (seed === undefined) input.select()
  else input.setSelectionRange(seed.length, seed.length)
}

// Opens the editor now, or when the chart that holds the step is drawn.
const requestEdit = id => {
  if (chart?.boxes.has(id)) openEditor(id)
  else pendingEdit = id
}

// ---- selection bar

const selBarButton = (label, className, onClick) => {
  const node = button('', `sel-btn ${className}`, onClick)
  node.setAttribute('aria-label', label)
  node.title = label

  return node
}

const updateSelBar = () => {
  const bar = selBarEl
  const view = chart?.view
  if (bar === null || !bar.isConnected || view === undefined) return
  const shown = editable(view) && editing === null && !dragging ? liveSelection() : []
  bar.replaceChildren()
  if (shown.length === 0) {
    bar.hidden = true

    return
  }
  const nodes = shown.map(id => chart.byId.get(id))
  if (confirmMany) {
    const count = topmostIds(view.plan.nodes, shown).length
    const yes = button('Delete', 'danger', () => requestRemoveMany(chart.view))
    bar.append(
      el('span', 'sel-ask', count === 1 ? 'Delete this step and its sub-steps?' : `Delete ${count} steps and their sub-steps?`),
      yes,
      button('Keep', 'secondary', () => {
        confirmMany = false
        updateSelBar()
      }),
    )
    if (focusConfirm) {
      focusConfirm = false
      queueMicrotask(() => yes.focus())
    }
    bar.hidden = false
    placeSelBar()

    return
  }
  const statuses = el('div', 'sel-group')
  statuses.setAttribute('role', 'group')
  statuses.setAttribute('aria-label', 'Status')
  for (const status of Object.keys(STATUS_LABELS)) {
    const swatch = selBarButton(STATUS_LABELS[status], 'sel-status', () => {
      const ops = liveSelection()
        .filter(id => chart.byId.get(id).status !== status)
        .map(id => ({ op: 'update', id, patch: { status } }))
      perform(chart.view, mapped(chart.view, ops))
    })
    swatch.setAttribute('aria-pressed', String(nodes.every(node => node.status === status)))
    const glyph = svg('svg', { width: 20, height: 20, viewBox: '0 0 20 20', 'aria-hidden': 'true', focusable: 'false' })
    glyph.append(drawGlyph(status, 10, 10))
    swatch.append(glyph)
    statuses.append(swatch)
  }
  bar.append(statuses)
  const remove = selBarButton(shown.length === 1 ? 'Delete step' : 'Delete steps', 'sel-remove', () => requestRemoveMany(chart.view))
  remove.append(iconSvg(ICONS.trash))
  if (shown.length === 1) {
    const [id] = shown
    const owners = el('div', 'sel-group')
    owners.setAttribute('role', 'group')
    owners.setAttribute('aria-label', 'Owner')
    for (const [value, text] of OWNER_CHOICES) {
      const choice = selBarButton(text, 'sel-seg', () => {
        if ((chart.byId.get(id)?.owner ?? 'claude') !== value) perform(chart.view, mapped(chart.view, [{ op: 'update', id, patch: { owner: value } }]))
      })
      choice.textContent = text
      choice.setAttribute('aria-pressed', String((nodes[0].owner ?? 'claude') === value))
      owners.append(choice)
    }
    const after = selBarButton('Add step after', 'sel-act', () => addAfter(chart.view, id))
    after.append(iconSvg(ICONS.after))
    const child = selBarButton('Add sub-step', 'sel-act', () => addChild(chart.view, id))
    child.append(iconSvg(ICONS.child))
    child.disabled = depthOf(view.plan.nodes, id) + 1 > MAX_DEPTH
    bar.append(el('span', 'sel-sep'), owners, el('span', 'sel-sep'), after, child, remove)
  } else bar.append(el('span', 'sel-sep'), remove)
  bar.hidden = false
  placeSelBar()
}

// Centred above the selection's bounding box (below it when there is no room), kept in the canvas.
const placeSelBar = () => {
  const bar = selBarEl
  if (bar === null || !bar.isConnected || bar.hidden || chart === null) return
  const at = views.get(chart.view.sessionId)
  const boxes = liveSelection().map(id => chart.boxes.get(id)).filter(box => box !== undefined)
  if (at === undefined || boxes.length === 0) return
  const minX = Math.min(...boxes.map(box => box.x))
  const maxX = Math.max(...boxes.map(box => box.x + box.w))
  const minY = Math.min(...boxes.map(box => box.y))
  const maxY = Math.max(...boxes.map(box => box.y + box.h))
  const gap = 12
  const { width, height } = bar.getBoundingClientRect()
  const canvas = chartEl.getBoundingClientRect()
  const centre = ((minX + maxX) / 2) * at.k + at.x
  const top = minY * at.k + at.y
  const above = top - gap - height >= 8
  const x = Math.min(Math.max(centre, width / 2 + 8), Math.max(width / 2 + 8, canvas.width - width / 2 - 8))
  bar.style.left = `${x}px`
  bar.style.top = `${above ? top - gap : maxY * at.k + at.y + gap}px`
  bar.style.transform = above ? 'translate(-50%, -100%)' : 'translate(-50%, 0)'
}

let hoverId = null
let hideTimer = null
let actionsEl = null

const placeActions = box => {
  if (actionsEl === null || box === undefined) return
  const width = ACTION_SIZE * 3 + ACTION_GAP * 2
  actionsEl.setAttribute('transform', `translate(${box.x + box.w - width} ${box.y - 15})`)
  actionsEl.classList.add('show')
}

const hideActions = () => {
  hoverId = null
  actionsEl?.classList.remove('show')
}

// The session's frame around the whole flowchart, labelled with its name and short id in its colour.
const FRAME_INSET = 10
const frameRect = (layout, dots) =>
  svg('rect', { class: 'frame-fill', x: FRAME_INSET, y: FRAME_INSET, width: layout.width - FRAME_INSET * 2, height: layout.height - FRAME_INSET * 2, rx: 14, fill: `url(#${dots})` })

const drawFrame = (view, layout) => {
  const frame = svg('g', { class: 'frame' })
  const label = svg('text', { class: 'frame-label', x: FRAME_INSET + 4, y: FRAME_INSET - 6 }, sessionLabel(view))
  label.append(svg('tspan', { class: 'frame-id', dx: 8 }, shortId(view.sessionId)))
  frame.append(
    frameRect(layout, 'dots'),
    svg('rect', { class: 'frame-box', x: FRAME_INSET, y: FRAME_INSET, width: layout.width - FRAME_INSET * 2, height: layout.height - FRAME_INSET * 2, rx: 14 }),
    label,
  )

  return frame
}

const drawChart = view => {
  // The editor is wiped with the rest; render() never gets here while one is open on the same session.
  editing = null
  selBarEl = null
  chartEl.replaceChildren()
  svgEl = null
  viewportEl = null
  zoomByCurrent = null
  currentFit = null
  chart = null
  actionsEl = null
  if (view.plan.nodes.length === 0) {
    selectedIds = new Set()
    selectedId = null
    const empty = el('div', 'empty')
    empty.append(el('p', '', 'This session has no plan yet.'))
    if (editable(view)) {
      empty.append(
        button('Start a plan', 'primary', () => {
          addAndEdit(view, firstStepOp())
        }),
      )
    }
    chartEl.append(empty)

    return
  }
  const layout = layoutPlan(view.plan.nodes, measure, planRoom())
  const byId = new Map(view.plan.nodes.map(node => [node.id, node]))
  const boxes = new Map(layout.boxes.map(box => [box.id, box]))
  chart = { view, layout, byId, boxes }
  selectedIds = new Set([...selectedIds].filter(id => byId.has(id)))
  if (selectedId !== null && !selectedIds.has(selectedId)) selectedId = [...selectedIds].pop() ?? null
  svgEl = svg('svg', { role: 'img', 'aria-label': view.plan.title || 'Plan flowchart', tabindex: 0 })
  const defs = svg('defs')
  const marker = svg('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto' })
  marker.append(svg('path', { class: 'arrow', d: 'M0 0 L10 5 L0 10 z' }))
  // The dots fill the frame inside the panned group, so they pan and zoom with it and stop at its edge.
  const pattern = svg('pattern', { id: 'dots', width: 16, height: 16, patternUnits: 'userSpaceOnUse' })
  pattern.append(svg('circle', { class: 'dot', cx: 1, cy: 1, r: 1 }))
  defs.append(marker, pattern)
  viewportEl = svg('g')
  viewportEl.append(drawFrame(view, layout))
  for (const box of layout.boxes.filter(b => b.kind === 'group')) viewportEl.append(drawGroup(box, byId.get(box.id)))
  for (const edge of layout.edges) viewportEl.append(svg('path', { class: 'edge', d: edgePath(edge.points), 'marker-end': 'url(#arrow)' }))
  for (const b of layout.bars) viewportEl.append(svg('rect', { class: 'bar-node', x: b.x, y: b.y, width: b.w, height: BAR_HEIGHT, rx: 1.5 }))
  for (const box of layout.boxes.filter(b => b.kind === 'step')) {
    const node = byId.get(box.id)
    if (node) viewportEl.append(drawStep(box, node))
  }
  if (editable(view)) {
    actionsEl = svg('g', { class: 'actions' })
    actionsEl.append(
      svg('rect', { class: 'act-bg', x: -3, y: -3, width: ACTION_SIZE * 3 + ACTION_GAP * 2 + 6, height: ACTION_SIZE + 6, rx: 8 }),
      actionButton(0, 'after', 'Add step after', () => hoverId && addAfter(chart.view, hoverId)),
      actionButton(1, 'child', 'Add sub-step', () => hoverId && addChild(chart.view, hoverId)),
      actionButton(2, 'remove', 'Delete step', () => hoverId && requestRemove(chart.view, hoverId)),
    )
    viewportEl.append(actionsEl)
    attachHover()
  }
  svgEl.append(defs, viewportEl)
  chartEl.append(svgEl)
  // A plan that re-wrapped into other columns is fitted again, unless the person moved the view.
  const rewrapped = drawnBreaks.has(view.sessionId) && drawnBreaks.get(view.sessionId) !== layout.breaks && !touched.has(view.sessionId)
  drawnBreaks.set(view.sessionId, layout.breaks)
  if (!views.has(view.sessionId) || rewrapped) fitView(layout, view.sessionId)
  else applyView(views.get(view.sessionId))
  currentFit = floor => fitView(layout, view.sessionId, floor)
  attachInteraction(view, layout)
  const tools = el('div', 'canvas-tools')
  const tool = (d, label, run) =>
    iconButton(d, label, 'tool', () => {
      run()
      svgEl?.focus()
    })
  tools.append(
    tool(ICONS.zoomIn, withKey('Zoom in', 'zoom-in'), () => zoomByCurrent?.(1.2)),
    tool(ICONS.zoomOut, withKey('Zoom out', 'zoom-out'), () => zoomByCurrent?.(1 / 1.2)),
    tool(ICONS.fit, withKey('Fit to view', 'fit'), () => currentFit?.(FIT_BUTTON_MIN)),
  )
  chartEl.append(tools)
  selBarEl = el('div', 'sel-bar')
  selBarEl.setAttribute('role', 'toolbar')
  selBarEl.setAttribute('aria-label', 'Selection')
  selBarEl.hidden = true
  chartEl.append(selBarEl)
  updateSelBar()
  if (pendingEdit !== null) {
    const id = pendingEdit
    pendingEdit = null
    if (boxes.has(id)) openEditor(id)
  }
}

const attachHover = () => {
  viewportEl.addEventListener('pointerover', event => {
    if (dragging) return
    clearTimeout(hideTimer)
    const node = event.target.closest?.('[data-id]')
    if (node === null || node === undefined || node.dataset.id === '') {
      if (!event.target.closest?.('.actions')) hideTimer = setTimeout(hideActions, HIDE_ACTIONS_MS)

      return
    }
    if (selectedIds.has(node.dataset.id)) return hideActions()
    hoverId = node.dataset.id
    placeActions(chart?.boxes.get(hoverId))
    const child = actionsEl.querySelectorAll('.act')[1]
    const tooDeep = depthOf(chart.view.plan.nodes, hoverId) + 1 > MAX_DEPTH
    child?.classList.toggle('disabled', tooDeep)
  })
  svgEl?.addEventListener('pointerleave', () => {
    clearTimeout(hideTimer)
    hideTimer = setTimeout(hideActions, HIDE_ACTIONS_MS)
  })
}

// Pan and zoom the canvas; drag a step to move it; click to select.
const attachInteraction = (view, layout) => {
  const sessionId = view.sessionId
  const pointers = new Map()
  let pinchStart = null
  let gesture = null
  let drop = null
  let ghost = null
  let line = null
  let into = null
  let marquee = null
  let marqueeIds = new Set()
  // Where the last press landed, in layout space: the first click of a double-click can resize the canvas.
  let pressPoint = null
  const current = () => views.get(sessionId)
  const zoomAt = (clientX, clientY, factor) => {
    const v = current()
    const rect = svgEl.getBoundingClientRect()
    const px = clientX - rect.left
    const py = clientY - rect.top
    const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.k * factor))
    const ratio = k / v.k
    views.set(sessionId, { k, x: px - (px - v.x) * ratio, y: py - (py - v.y) * ratio })
    touched.add(sessionId)
    applyView(current())
  }
  zoomByCurrent = factor => {
    const rect = svgEl.getBoundingClientRect()
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor)
  }
  const toLayout = (clientX, clientY) => {
    const v = current()
    const rect = svgEl.getBoundingClientRect()

    return { x: (clientX - rect.left - v.x) / v.k, y: (clientY - rect.top - v.y) / v.k }
  }
  const clearDrop = () => {
    marquee?.remove()
    marquee = null
    ghost?.remove()
    line?.remove()
    into?.remove()
    ghost = null
    line = null
    into = null
    drop = null
  }
  const showDrop = (event) => {
    const point = toLayout(event.clientX, event.clientY)
    const box = layout.boxes.find(item => item.id === gesture.nodeId)
    if (ghost === null) {
      ghost = svg('rect', { class: 'ghost', width: box.w, height: box.h, rx: 8 })
      viewportEl.append(ghost)
    }
    ghost.setAttribute('x', point.x - box.w / 2)
    ghost.setAttribute('y', point.y - box.h / 2)
    line?.remove()
    into?.remove()
    line = null
    into = null
    drop = null
    const target = dropTargetAt(layout, view.plan.nodes, gesture.nodeId, point.x, point.y)
    if (target === null) return
    const op = dropOp(view.plan, gesture.nodeId, target.parentId, target.slot)
    if (op === null) return
    drop = op
    const gap = target.gap
    line = gap.kind === 'h'
      ? svg('line', { class: 'drop-line', x1: gap.x, y1: gap.y, x2: gap.x + gap.length, y2: gap.y })
      : svg('line', { class: 'drop-line', x1: gap.x, y1: gap.y, x2: gap.x, y2: gap.y + gap.length })
    viewportEl.append(line)
    const parentBox = target.parentId === null ? undefined : layout.boxes.find(item => item.id === target.parentId)
    if (parentBox) {
      into = svg('rect', { class: 'drop-into', x: parentBox.x, y: parentBox.y, width: parentBox.w, height: parentBox.h, rx: 12 })
      viewportEl.insertBefore(into, viewportEl.firstChild)
    }
  }
  // The step under a layout point, or a group when the point is on its header.
  const boxAt = (x, y) => {
    const inside = box => x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h
    const step = layout.boxes.find(box => box.kind === 'step' && inside(box))
    if (step !== undefined) return step

    return layout.boxes.find(box => box.kind === 'group' && inside(box) && y <= box.y + GROUP_HEADER)
  }
  const drawMarquee = event => {
    const point = toLayout(event.clientX, event.clientY)
    const from = gesture.origin
    const x = Math.min(from.x, point.x)
    const y = Math.min(from.y, point.y)
    const w = Math.abs(point.x - from.x)
    const h = Math.abs(point.y - from.y)
    if (marquee === null) {
      marquee = svg('rect', { class: 'marquee' })
      viewportEl.append(marquee)
    }
    for (const [name, value] of Object.entries({ x, y, width: w, height: h })) marquee.setAttribute(name, value)
    const hits = box => box.x < x + w && box.x + box.w > x && box.y < y + h && box.y + box.h > y
    marqueeIds = new Set(
      layout.boxes
        .filter(box => view.plan.nodes.some(node => node.id === box.id) && (box.kind === 'step' ? hits(box) : hits({ ...box, h: GROUP_HEADER })))
        .map(box => box.id),
    )
    for (const node of chartEl.querySelectorAll('[data-id]')) node.classList.toggle('selected', marqueeIds.has(node.dataset.id))
  }
  // Double-click on empty canvas adds a step where the point falls in the layout.
  const addAtPoint = point => {
    const nodes = view.plan.nodes
    const target = dropTargetAt(layout, nodes, '\u0000none', point.x, point.y)
    const op = target === null ? insertAtOp(view.plan, null, sortedKids(nodes, null).length) : insertAtOp(view.plan, target.parentId, target.slot)
    addAndEdit(view, op)
  }
  svgEl.addEventListener('dblclick', event => {
    if (!editable(view) || event.target.closest?.('.actions')) return
    const point = pressPoint ?? toLayout(event.clientX, event.clientY)
    const hit = boxAt(point.x, point.y)
    if (hit === undefined) addAtPoint(point)
    else {
      selectNode(hit.id)
      openEditor(hit.id)
    }
  })
  svgEl.addEventListener('wheel', event => {
    event.preventDefault()
    closeEditor(true)
    const action = wheelAction(event)
    if (action.kind === 'none') return
    if (action.kind === 'zoom') {
      zoomAt(event.clientX, event.clientY, action.factor)

      return
    }
    views.set(sessionId, { ...current(), x: current().x + action.dx })
    touched.add(sessionId)
    applyView(current())
  }, { passive: false })
  svgEl.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('.actions')) return
    if (editing !== null) {
      // The first press only closes the editor; a redraw from the commit would drop this gesture.
      const own = svgEl
      closeEditor(true)
      if (svgEl !== own) return
    }
    dragging = true
    pressPoint = toLayout(event.clientX, event.clientY)
    if (selBarEl !== null) selBarEl.hidden = true
    hideActions()
    svgEl.setPointerCapture(event.pointerId)
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    svgEl.classList.add('dragging')
    if (pointers.size === 1) {
      const hit = event.target.closest('[data-id]')
      const id = hit && hit.dataset.id !== '' ? hit.dataset.id : null
      const shift = event.shiftKey && editable(view)
      gesture = {
        kind: id === null ? (shift ? 'marquee' : 'pan') : 'node',
        nodeId: id,
        shift,
        origin: toLayout(event.clientX, event.clientY),
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
      }
    } else {
      gesture = { kind: 'pan', nodeId: null, startX: 0, startY: 0, moved: true }
      const [a, b] = [...pointers.values()]
      pinchStart = Math.hypot(a.x - b.x, a.y - b.y)
    }
  })
  svgEl.addEventListener('pointermove', event => {
    const last = pointers.get(event.pointerId)
    if (!last || gesture === null) return
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointers.size === 2 && pinchStart) {
      const [a, b] = [...pointers.values()]
      const distance = Math.hypot(a.x - b.x, a.y - b.y)
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, distance / pinchStart)
      pinchStart = distance

      return
    }
    if (!gesture.moved && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > DRAG_START_PX) {
      gesture.moved = true
      if (gesture.kind === 'node' && !editable(view)) gesture.kind = 'pan'
      if (gesture.kind === 'node') svgEl.classList.add('moving')
    }
    if (!gesture.moved) return
    if (gesture.kind === 'node') return showDrop(event)
    if (gesture.kind === 'marquee') return drawMarquee(event)
    const v = current()
    views.set(sessionId, { ...v, x: v.x + event.clientX - last.x, y: v.y + event.clientY - last.y })
    touched.add(sessionId)
    applyView(current())
  })
  const finish = (event, cancelled) => {
    pointers.delete(event.pointerId)
    pinchStart = null
    if (pointers.size > 0) return
    const done = gesture
    gesture = null
    svgEl.classList.remove('dragging', 'moving')
    if (!cancelled && done !== null) {
      if (done.kind === 'node' && !done.moved && done.shift) toggleSelect(done.nodeId)
      else if (done.kind === 'node' && !done.moved) selectNode(done.nodeId)
      else if (done.kind === 'node' && drop !== null) {
        selectMany([done.nodeId])
        perform(view, [drop])
      } else if (done.kind === 'pan' && !done.moved) selectNode(null)
      else if (done.kind === 'marquee' && done.moved) selectMany([...marqueeIds])
    }
    if (cancelled) applySelectionClasses()
    clearDrop()
    dragging = false
    updateSelBar()
    // An update that arrived during the drag is drawn now.
    if (redrawAfterDrag) {
      redrawAfterDrag = false
      render()
    }
  }
  svgEl.addEventListener('pointerup', event => finish(event, false))
  svgEl.addEventListener('pointercancel', event => finish(event, true))
}

// ---- header: title, approval, message

const buildHead = view => {
  headEl.replaceChildren()
  composerEl.replaceChildren()
  composerEl.hidden = !editable(view)
  const refs = {}
  const barRow = el('div', 'head-bar')
  refs.project = el('span', 'project')
  refs.sid = copyButton('', 'sid', 'Copy resume command', () => resumeCommand(view.sessionId))
  refs.link = copyButton(ICONS.link, 'icon-btn link', 'Copy link to this session', () => sessionLink(location.origin, view.sessionId))
  const state = el('span', 'state')
  refs.dot = el('span', 'state-dot')
  refs.marker = el('span', 'marker')
  state.append(refs.dot, refs.marker)
  refs.cwd = el('span', 'cwd')
  const activity = el('div', 'activity')
  refs.pulse = el('span', 'pulse')
  refs.activity = el('span', 'activity-text')
  activity.append(refs.pulse, refs.activity)
  barRow.append(refs.project, refs.sid, refs.link, state, refs.cwd, activity)
  buildModeControl(refs)
  barRow.append(refs.mode)
  if (view.state === 'ended') {
    const remove = button('', 'ghost-danger remove-session', () => removeSession(view.sessionId))
    remove.append(iconSvg(ICONS.trash), el('span', '', 'Remove'))
    barRow.append(remove)
  }
  addHelpButton(barRow)
  const main = el('div', 'head-main')
  const left = el('div', 'head-title')
  if (editable(view)) {
    refs.title = el('input', 'plan-title')
    refs.title.type = 'text'
    refs.title.maxLength = 200
    refs.title.setAttribute('aria-label', 'Plan title')
    refs.title.placeholder = 'Plan title'
    const commitTitle = () => {
      const shown = displayOf(rawOf(headKeySession()))
      const next = refs.title.value.trim()
      if (next === '') refs.title.value = shown.plan.title
      else if (next !== shown.plan.title) perform(shown, [{ op: 'setTitle', title: next }])
    }
    refs.title.addEventListener('blur', commitTitle)
    refs.title.addEventListener('keydown', event => {
      if (event.key === 'Enter') refs.title.blur()
      if (event.key === 'Escape') {
        refs.title.value = displayOf(rawOf(headKeySession())).plan.title
        refs.title.blur()
      }
    })
    left.append(refs.title)
  } else {
    refs.plan = el('div', 'plan')
    left.append(refs.plan)
  }
  const right = el('div', 'head-right')
  refs.progress = el('div', 'progress')
  refs.progressText = el('span', 'count')
  refs.approval = el('div', 'approval')
  refs.awaiting = el('span', 'awaiting', 'Awaiting approval')
  refs.approved = el('span', 'approved')
  refs.approved.append(iconSvg(ICONS.check, { size: 12, box: 12, className: 'icon check-icon' }), el('span', '', 'Approved'))
  refs.approve = button('Approve and start', 'primary', () => {
    const raw = rawOf(headKeySession())
    if (raw) perform(displayOf(raw), [{ op: 'approve', rev: raw.plan.rev ?? 0 }], { record: false })
  })
  refs.approval.append(refs.awaiting, refs.approved, refs.approve)
  right.append(refs.progress, refs.approval)
  main.append(left, right)
  refs.notice = el('div', 'notice')
  refs.notice.setAttribute('role', 'status')
  refs.main = main
  headEl.append(barRow, main, refs.chainHead, refs.notice)
  if (editable(view)) {
    refs.message = el('input')
    refs.message.type = 'text'
    refs.message.maxLength = 2000
    refs.message.placeholder = 'Message Claude'
    refs.message.setAttribute('aria-label', 'Message Claude')
    refs.send = el('button', 'send')
    refs.send.type = 'submit'
    refs.send.setAttribute('aria-label', 'Send')
    refs.send.append(iconSvg(ICONS.send, { className: 'icon send-icon' }))
    refs.send.disabled = true
    // Esc leaves the field, so the canvas shortcuts work again without reaching for the mouse.
    refs.message.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.isComposing) refs.message.blur()
    })
    refs.message.addEventListener('input', () => {
      refs.send.disabled = refs.message.value.trim() === ''
    })
    // Assigned, not added: the composer form outlives each build of the header.
    composerEl.onsubmit = event => {
      event.preventDefault()
      const text = refs.message.value.trim()
      const raw = rawOf(headKeySession())
      if (text === '' || !raw) return
      refs.message.value = ''
      refs.send.disabled = true
      perform(displayOf(raw), [{ op: 'message', text }], {
        record: false,
        onFail: () => {
          refs.message.value = text
          refs.send.disabled = false
        },
      })
    }
    composerEl.append(refs.message, refs.send)
  }
  headRefs = refs
}

const headKeySession = () => headKey.split('|')[0]

// Relative luminance of #rrggbb, to pick dark or light ink on the accent.
const luminanceOf = hex => {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return 1
  const value = parseInt(hex.slice(1), 16)
  const [r, g, b] = [value >> 16, (value >> 8) & 255, value & 255].map(channel => {
    const c = channel / 255

    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })

  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const updateHead = view => {
  const refs = headRefs
  const state = editsOf(view.sessionId)
  const { done, total } = progressOf(view)
  const live = view.state === 'live'
  refs.project.textContent = sessionLabel(view)
  refs.project.title = view.name ? view.project : ''
  refs.sid.firstChild.textContent = shortId(view.sessionId)
  refs.marker.textContent = STATE_LABELS[view.state] ?? 'Ended'
  refs.dot.className = `state-dot${live ? ' live' : ''}`
  refs.cwd.textContent = view.cwd
  refs.cwd.title = view.cwd
  if (refs.title) {
    if (document.activeElement !== refs.title) refs.title.value = view.plan.title
  } else refs.plan.textContent = view.plan.title || 'No plan'
  const approval = view.plan.approval
  const asking = view.approvalRequired === true && approval !== undefined
  const waiting = asking && approval.state === 'draft' && view.plan.nodes.length > 0
  const approved = asking && approval.state === 'approved'
  refs.approval.hidden = !(waiting || approved)
  refs.awaiting.hidden = !(waiting && !editable(view))
  refs.approved.hidden = !approved
  if (approved) refs.approved.title = `Approved at revision ${approval.approvedRev}`
  else refs.approved.removeAttribute('title')
  refs.approve.hidden = !(waiting && editable(view))
  refs.approve.disabled = state.pending.some(entry => entry.ops.some(op => op.op === 'approve'))
  refs.progress.replaceChildren(bar(done, total, view.accent), refs.progressText)
  refs.progressText.textContent = `${done}/${total}`
  refs.activity.textContent = activityText(view)
  refs.pulse.hidden = !(live && view.activity?.phase !== undefined && view.activity.phase !== 'idle')
  refs.notice.textContent = state.notice
  refs.notice.hidden = state.notice === ''
  const root = document.documentElement.style
  root.setProperty('--accent', view.accent)
  root.setProperty('--session', colorOf(view.sessionId))
  const accentL = luminanceOf(view.accent)
  const darkContrast = (accentL + 0.05) / (0.0093 + 0.05)
  const whiteContrast = 1.05 / (accentL + 0.05)
  root.setProperty('--ink-on-accent', darkContrast >= whiteContrast ? '#18181b' : '#ffffff')
}

const bar = (done, total, accent) => {
  const track = el('div', 'bar')
  const fill = document.createElement('span')
  fill.style.width = `${total === 0 ? 0 : Math.round((done / total) * 100)}%`
  fill.style.background = accent
  track.append(fill)

  return track
}

// ---- inspector

const savedText = view => {
  const state = editsOf(view.sessionId)
  if (state.pending.length > 0) return { text: 'Saving', error: false }
  if (state.saved?.error) return { text: `Not saved: ${state.saved.error}`, error: true }
  if (state.saved?.ok) return { text: state.saved.warning ? `Saved. Note: ${state.saved.warning}` : 'Saved', error: false }

  return { text: '', error: false }
}

const updateSaveLine = view => {
  if (saveLineEl === null || !saveLineEl.isConnected) return
  const { text, error } = savedText(view)
  saveLineEl.textContent = text
  saveLineEl.classList.toggle('error', error)
}

const field = (labelText, control) => {
  const wrap = el('label', 'field')
  wrap.append(el('span', 'label', labelText), control)

  return wrap
}

const buildInspector = (view, node) => {
  inspectorEl.replaceChildren()
  const canEdit = editable(view)
  const nodeId = () => realId(editsOf(view.sessionId), node.id)
  const currentNode = () => chart?.view.plan.nodes.find(item => item.id === nodeId())
  const timers = new Map()
  const fields = []
  const commit = (key, value) => {
    const live = currentNode()
    if (!live) return
    const before = live[key] ?? (key === 'owner' ? 'claude' : '')
    if (before === value) return
    perform(chart.view, [{ op: 'update', id: live.id, patch: { [key]: value } }])
  }
  const textField = (key, labelText, control, required) => {
    control.value = node[key] ?? ''
    control.disabled = !canEdit
    const flush = () => {
      clearTimeout(timers.get(key))
      if (required && control.value.trim() === '') {
        control.value = currentNode()?.[key] ?? ''

        return
      }
      commit(key, required ? control.value.trim() : control.value)
    }
    control.addEventListener('input', () => {
      clearTimeout(timers.get(key))
      timers.set(key, setTimeout(flush, TYPE_IDLE_MS))
    })
    control.addEventListener('blur', flush)
    fields.push([control, key])

    return field(labelText, control)
  }
  // Top bar: save state, close.
  const topBar = el('div', 'insp-bar')
  saveLineEl = el('div', 'save-line')
  saveLineEl.setAttribute('role', 'status')
  const close = iconButton(ICONS.remove, 'Close', 'icon-btn', () => {
    selectNode(null)
    svgEl?.focus()
  })
  topBar.append(saveLineEl, close)

  const body = el('div', 'insp-body')
  if (node.addedAfterApproval) body.append(el('div', 'added-note', 'Added by Claude after approval'))
  const title = el('input', 'insp-title')
  title.type = 'text'
  title.maxLength = 120
  const how = el('textarea')
  how.rows = 5
  how.maxLength = 2000
  const doneWhen = el('textarea')
  doneWhen.rows = 3
  doneWhen.maxLength = 400
  const note = el('input')
  note.type = 'text'
  note.maxLength = 300
  body.append(textField('title', 'What', title, true))

  const owner = el('div', 'segmented')
  owner.setAttribute('role', 'radiogroup')
  owner.setAttribute('aria-label', 'Owner')
  for (const [value, text] of OWNER_CHOICES) {
    const choice = button(text, 'segment', () => {
      commit('owner', value)
      for (const other of owner.children) other.setAttribute('aria-checked', String(other === choice))
    })
    choice.setAttribute('role', 'radio')
    choice.setAttribute('aria-checked', String((node.owner ?? 'claude') === value))
    choice.disabled = !canEdit
    owner.append(choice)
  }
  const status = el('select')
  for (const [value, text] of Object.entries(STATUS_LABELS)) {
    const option = el('option', '', text)
    option.value = value
    status.append(option)
  }
  status.value = node.status
  status.disabled = !canEdit
  status.addEventListener('change', () => commit('status', status.value))
  const pair = el('div', 'field-pair')
  pair.append(field('Status', status), field('Owner', owner))
  body.append(pair, textField('detail', 'How', how, false), textField('doneWhen', 'Done when', doneWhen, false), textField('note', 'Note', note, false))
  if (hasKids(view.plan, node.id)) {
    const row = el('label', 'check-row')
    const box = el('input')
    box.type = 'checkbox'
    box.checked = node.parallel === true
    box.disabled = !canEdit
    box.addEventListener('change', () => {
      const live = currentNode()
      if (live) perform(chart.view, [{ op: 'update', id: live.id, patch: { parallel: box.checked } }])
    })
    row.append(box, el('span', '', 'Run sub-steps in parallel'))
    body.append(row)
  }
  const parallelBox = body.querySelector('.check-row input')
  inspectorSync = live => {
    for (const [control, key] of fields) if (control !== document.activeElement) control.value = live[key] ?? ''
    for (const [index, other] of [...owner.children].entries()) other.setAttribute('aria-checked', String((live.owner ?? 'claude') === OWNER_CHOICES[index][0]))
    if (status !== document.activeElement) status.value = live.status
    if (parallelBox) parallelBox.checked = live.parallel === true
  }
  inspectorEl.append(topBar, body)
  if (canEdit) {
    const foot = el('div', 'insp-foot')
    const del = button('', 'ghost-danger', () => requestRemove(chart.view, nodeId()))
    del.append(iconSvg(ICONS.trash), el('span', '', 'Delete step'))
    foot.append(del)
    inspectorEl.append(foot)
  }
  updateSaveLine(view)
}

const renderInspector = () => {
  const view = chart?.view
  const node = view && selectedId !== null ? chart.byId.get(selectedId) : undefined
  if (node === undefined) {
    if (selectedId !== null && view && !chart.byId.has(selectedId)) selectedId = null
    inspectorEl.hidden = true
    appEl.classList.remove('with-inspector')
    inspectorEl.replaceChildren()
    inspectorKey = ''
    saveLineEl = null
    inspectorSync = null

    return
  }
  inspectorEl.hidden = false
  appEl.classList.add('with-inspector')
  const key = `${view.sessionId}:${node.id}:${editable(view)}:${node.addedAfterApproval === true}`
  // The same step is refreshed in place: a rebuild under the cursor would lose a click or the typing.
  if (key === inspectorKey && inspectorSync !== null) {
    inspectorSync(node)
    updateSaveLine(view)

    return
  }
  inspectorKey = key
  buildInspector(view, node)
}

// ---- help panel and shortcuts
// keys.mjs decides which key is which shortcut; the actions run here, on the same functions the buttons call.

const withKey = (label, id) => (keys === null ? label : `${label} (${keys.shortcutText(id, IS_MAC)})`)

let helpDialog = null
const helpOpen = () => helpDialog !== null && helpDialog.open
const closeHelp = () => helpDialog?.close()

const openHelp = () => {
  if (keys === null) return
  if (helpDialog === null) {
    helpDialog = buildHelp()
    document.body.append(helpDialog)
  }
  if (!helpDialog.open) helpDialog.showModal()
}

const addHelpButton = bar => {
  if (keys === null || bar.querySelector('.help-btn') !== null) return
  if (bar.querySelector('.settings-btn') === null) bar.append(iconButton(ICONS.settings, 'Settings', 'icon-btn settings-btn', openSettings))
  const node = iconButton(ICONS.help, 'Help', 'icon-btn help-btn', openHelp)
  node.title = withKey('Help', 'help')
  bar.append(node)
}

// With no session the header is empty; the help button still has a place.
const addHelpOnlyBar = () => {
  if (keys === null) return
  const bar = el('div', 'head-bar')
  addHelpButton(bar)
  headEl.append(bar)
}

// Called once keys.mjs has loaded: adds the button to the header already drawn and redraws the canvas
// tools so their titles name the shortcuts.
const mountHelp = () => {
  const bar = headEl.querySelector('.head-bar')
  if (bar !== null) addHelpButton(bar)
  else if (headEl.childElementCount === 0) addHelpOnlyBar()
  drawnJson = null
  chainDrawnKey = null
  render()
}

const keysNode = text => {
  const wrap = el('span', 'help-keys')
  for (const [index, combo] of keys.keyParts(text, IS_MAC).entries()) {
    if (index > 0) wrap.append(el('span', 'help-or', 'or'))
    const group = el('span', 'help-combo')
    for (const part of combo) group.append(el('kbd', '', part))
    wrap.append(group)
  }

  return wrap
}

const helpGroup = (title, rows) => {
  const group = el('div', 'help-group')
  group.append(el('h3', 'help-group-title', title), ...rows)

  return group
}

const shortcutRows = group =>
  keys.SHORTCUTS.filter(item => item.group === group).map(item => {
    const row = el('div', 'help-row')
    row.append(el('span', 'help-label', item.label), keysNode(IS_MAC ? item.mac : item.other))

    return row
  })

// Mouse gestures as [what, how]: they are not keys, so keys.mjs does not list them.
const HELP_MOUSE = [
  ['Pan', 'Drag canvas'],
  ['Zoom', 'Wheel / Pinch'],
  ['Select', 'Click'],
  ['Add to selection', 'Shift + Click'],
  ['Box select', 'Shift + Drag'],
  ['Move step', 'Drag step'],
  ['Add step / edit', 'Double-click'],
]

// The sheet's columns, balanced by row count.
const HELP_COLUMNS = [['General', 'Canvas'], ['Mouse', 'Sessions'], ['Plan editing']]

const mouseRows = () =>
  HELP_MOUSE.map(([label, gesture]) => {
    const row = el('div', 'help-row')
    row.append(el('span', 'help-label', label), el('span', 'help-text', gesture))

    return row
  })

const buildHelp = () => {
  const dialog = el('dialog', 'help')
  dialog.setAttribute('aria-label', 'Help')
  const box = el('div', 'help-box')
  const top = el('div', 'help-top')
  top.append(el('h2', 'help-heading', 'Keyboard shortcuts'), iconButton(ICONS.remove, 'Close', 'icon-btn', closeHelp))
  const grid = el('div', 'help-grid')
  for (const names of HELP_COLUMNS) {
    const column = el('div', 'help-col')
    column.append(...names.map(name => helpGroup(name, name === 'Mouse' ? mouseRows() : shortcutRows(name))))
    grid.append(column)
  }
  box.append(top, grid)
  dialog.append(box)
  // A click on the backdrop lands on the dialog element itself, not on the box inside it.
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close()
  })

  return dialog
}

// ---- settings panel: <config>/todo-list/settings.json through GET and POST /api/settings

const SETTINGS_SAVE_DELAY_MS = 450
let settingsDialog = null

// What a session acts on: the file's values, else the open session's own (its plugin options), else
// the defaults. Only the file's keys and the ones changed here are saved, so opening the panel never
// pins a plugin option into the file.
const effectiveSettings = (reply, session) => ({
  ...reply.defaults,
  ...(session?.settings ?? {}),
  ...reply.settings,
  approvalRule: { ...reply.defaults.approvalRule, ...reply.settings.approvalRule },
})

const settingToggle = (label, checked, onChange) => {
  const row = el('label', 'set-row')
  const input = el('input', 'set-switch')
  input.type = 'checkbox'
  input.checked = checked
  input.addEventListener('change', () => onChange(input.checked))
  row.append(el('span', 'set-label', label), input)

  return { row, input }
}

// A two-option choice in the same row layout as a toggle.
const settingChoice = (label, current, options, onChange) => {
  const row = el('label', 'set-row')
  const input = el('select', 'set-select')
  for (const [value, text] of options) {
    const option = el('option', null, text)
    option.value = value
    input.append(option)
  }
  input.value = current
  input.addEventListener('change', () => onChange(input.value))
  row.append(el('span', 'set-label', label), input)

  return { row, input }
}

const buildSettings = () => {
  const dialog = el('dialog', 'help settings')
  dialog.setAttribute('aria-label', 'Settings')
  const box = el('div', 'help-box')
  const top = el('div', 'help-top')
  top.append(el('h2', 'help-heading', 'Settings'), iconButton(ICONS.remove, 'Close', 'icon-btn', () => dialog.close()))
  const form = el('div', 'set-form')
  const status = el('p', 'set-status')
  status.setAttribute('role', 'status')
  const note = el('p', 'set-note', 'Applies to running sessions at their next prompt.')
  box.append(top, form, status, note)
  dialog.append(box)
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close()
  })
  dialog.formEl = form
  dialog.statusEl = status

  return dialog
}

const fillSettings = dialog => {
  const form = dialog.formEl
  const status = dialog.statusEl
  let timer = null
  let saving = Promise.resolve()
  let values = null
  // The keys the file holds plus the ones changed here: the only ones sent.
  let stored = {}
  const say = (text, failed = false) => {
    status.textContent = text
    status.classList.toggle('set-error', failed)
  }
  const send = () => {
    timer = null
    const body = JSON.parse(JSON.stringify(stored))
    saving = saving.then(async () => {
      try {
        await postAction('/api/settings', body)
        say('Saved')
      } catch (error) {
        say(`Not saved: ${error.message}`, true)
      }
    })
  }
  const save = immediate => {
    say('')
    if (timer !== null) clearTimeout(timer)
    if (immediate) send()
    else timer = setTimeout(send, SETTINGS_SAVE_DELAY_MS)
  }
  // Closing flushes a number still waiting to be saved.
  dialog.addEventListener('close', () => {
    if (timer !== null) {
      clearTimeout(timer)
      send()
    }
  })
  const setting = (label, key, rule) => {
    const holder = rule ? values.approvalRule : values
    return settingToggle(label, holder[key], checked => {
      holder[key] = checked
      if (rule) stored.approvalRule = { ...values.approvalRule }
      else stored[key] = checked
      refresh()
      save(true)
    })
  }
  let dependents = []
  const refresh = () => {
    for (const item of dependents) item.disabled = !values.approval
  }
  const draw = reply => {
    values = effectiveSettings(reply, selectedSession())
    stored = JSON.parse(JSON.stringify(reply.settings))
    form.replaceChildren()
    const wait = setting('Wait for approval', 'approval', false)
    const stepsRow = el('label', 'set-row')
    const steps = el('input', 'set-number')
    steps.type = 'number'
    steps.min = '0'
    steps.max = '50'
    steps.step = '1'
    steps.value = String(values.approvalRule.minSteps)
    steps.setAttribute('aria-label', 'Minimum steps, 0 means always')
    steps.addEventListener('input', () => {
      const n = Number(steps.value)
      if (steps.value === '' || !Number.isFinite(n)) return
      values.approvalRule.minSteps = Math.min(50, Math.max(0, Math.trunc(n)))
      stored.approvalRule = { ...values.approvalRule }
      save(false)
    })
    steps.addEventListener('change', () => {
      steps.value = String(values.approvalRule.minSteps)
    })
    stepsRow.append(el('span', 'set-label', 'Only when the plan has at least this many work steps (0 = always)'), steps)
    const nested = setting('or has nested steps', 'nested', true)
    const parallel = setting('or has parallel steps', 'parallel', true)
    const mine = setting('or has steps owned by you', 'userSteps', true)
    const group = el('div', 'set-group')
    group.append(stepsRow, nested.row, parallel.row, mine.row)
    dependents = [steps, nested.input, parallel.input, mine.input]
    const enforce = setting('Require a plan before Claude changes files', 'enforce', false)
    const builder = setting('Open the builder when a plan needs approval', 'openBuilder', false)
    const pane = setting('Open the pane at session start', 'autoOpenPane', false)
    const position = settingChoice(
      'Panel position (Auto lets Claude Code seat the pane; Bottom always shows the plan above the prompt)',
      values.panelPosition === 'bottom' ? 'bottom' : 'auto',
      [['auto', 'Auto'], ['bottom', 'Bottom']],
      value => {
        values.panelPosition = value
        stored.panelPosition = value
        save(true)
      },
    )
    form.append(wait.row, group, enforce.row, builder.row, pane.row, position.row)
    refresh()
  }
  fetch('/api/settings')
    .then(async response => {
      if (!response.ok) throw new Error(`The viewer answered ${response.status}`)
      draw(await response.json())
    })
    .catch(error => {
      form.replaceChildren()
      say(`Could not load the settings: ${error.message}`, true)
    })
}

const openSettings = () => {
  if (settingsDialog !== null) settingsDialog.remove()
  settingsDialog = buildSettings()
  document.body.append(settingsDialog)
  settingsDialog.showModal()
  fillSettings(settingsDialog)
}

const focusCanvas = () => (chainShown ? chartEl.querySelector('svg[tabindex]') : svgEl)?.focus({ preventScroll: true })

const isComposing = event => event.isComposing || event.keyCode === 229

// The new shortcuts. True when one acted (the browser's own action is then stopped). keys.shouldRun
// decides whether the key may act: never in a text field, except Mod+K, which leaves it for the message field.
const runShortcut = (event, inField) => {
  if (keys === null) return false
  const id = keys.matchShortcut(event, IS_MAC)
  if (!keys.shouldRun(id, { inField: Boolean(inField), composing: isComposing(event), helpOpen: false })) return false
  const view = chart?.view
  const acted = () => {
    event.preventDefault()

    return true
  }
  if (id === 'help') {
    openHelp()

    return acted()
  }
  if (id === 'zoom-in' || id === 'zoom-out') {
    const zoom = chainShown ? chainZoom : chart === null ? null : zoomByCurrent
    if (!zoom) return false
    zoom(id === 'zoom-in' ? 1.2 : 1 / 1.2)
    focusCanvas()

    return acted()
  }
  if (id === 'fit') {
    if (chainShown) {
      if (chainLayoutNow === null) return false
      fitChain(chainLayoutNow, chainViewKey, FIT_BUTTON_MIN)
    } else if (chart !== null && currentFit) currentFit(FIT_BUTTON_MIN)
    else return false
    focusCanvas()

    return acted()
  }
  if (id === 'view-plan' || id === 'view-chain') {
    const mode = headRefs?.mode
    if (mode === undefined || mode.hidden) return false
    setChainMode(headKeySession(), id === 'view-chain' ? 'chain' : 'plan')

    return acted()
  }
  if (id === 'session-prev' || id === 'session-next') {
    const { shown } = listed()
    if (shown.length === 0) return false
    const at = shown.indexOf(selectedSession())
    const next = Math.min(shown.length - 1, Math.max(0, at + (id === 'session-next' ? 1 : -1)))
    if (next !== at) location.hash = encodeURIComponent(shown[next].sessionId)

    return acted()
  }
  if (id === 'composer') {
    const message = headRefs?.message
    if (composerEl.hidden || message === undefined) return false
    message.focus()

    return acted()
  }
  if (id === 'select-all') {
    if (chart === null) return false
    const ids = view.plan.nodes.map(node => node.id).filter(nodeId => chart.boxes.has(nodeId))
    if (ids.length === 0) return false
    selectMany(ids)

    return acted()
  }
  const hasStep = view !== undefined && editable(view) && selectedId !== null && chart.byId.has(selectedId)
  if (id === 'edit-title') {
    if (!hasStep) return false
    openEditor(selectedId)

    return acted()
  }
  if (id === 'remove') {
    // Same reach as the Delete key: only with the canvas focused.
    if (!hasStep || (event.target !== document.body && event.target !== svgEl)) return false
    requestRemoveMany(view)

    return acted()
  }

  return false
}

// ---- keyboard

document.addEventListener('keydown', event => {
  // The help panel is modal: the plan behind it gets no keys, and ? closes it.
  if (helpOpen()) {
    if (keys?.shouldRun(keys.matchShortcut(event, IS_MAC), { inField: false, composing: isComposing(event), helpOpen: true })) {
      event.preventDefault()
      closeHelp()
    }

    return
  }
  const target = event.target
  const inField = target instanceof Element && target.closest('input, textarea, select')
  if (runShortcut(event, inField)) return
  const view = chart?.view
  if (!view) return
  const modifier = event.metaKey || event.ctrlKey
  const key = event.key.toLowerCase()
  if (modifier && !inField && !event.altKey && !event.shiftKey && editable(view) && (key === 'd' || key === 'c' || key === 'v')) {
    if (key === 'c') {
      if (copySelection(view)) event.preventDefault()
    } else {
      event.preventDefault()
      if (key === 'd') duplicateSelection(view)
      else pasteClipboard(view)
    }

    return
  }
  if (modifier && !inField && (key === 'z' || key === 'y')) {
    event.preventDefault()
    if (!editable(view)) return
    if (key === 'y' || event.shiftKey) redo(view)
    else undo(view)

    return
  }
  if (event.key === 'Escape' && !inField) {
    if (confirmMany) {
      confirmMany = false
      updateSelBar()
    } else selectNode(null)

    return
  }
  const onCanvas = target === document.body || target === svgEl
  if (inField || modifier || event.altKey || !onCanvas) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const ordered = planOrder(chart.layout).map(id => chart.boxes.get(id)).filter(box => box !== undefined)
    if (ordered.length === 0) return
    event.preventDefault()
    const at = ordered.findIndex(box => box.id === selectedId)
    const down = event.key === 'ArrowDown'
    const next = at < 0 ? (down ? 0 : ordered.length - 1) : Math.min(ordered.length - 1, Math.max(0, at + (down ? 1 : -1)))
    selectNode(ordered[next].id)

    return
  }
  if (selectedId === null || !editable(view)) return
  if (!chart.byId.has(selectedId)) return
  if (event.key === 'F2' || (event.key.length === 1 && event.key !== ' ' && selectedIds.size === 1)) {
    event.preventDefault()
    openEditor(selectedId, event.key === 'F2' ? undefined : event.key)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    addAfter(view, selectedId)
  } else if (event.key === 'Tab') {
    event.preventDefault()
    const op = event.shiftKey ? outdentOp(view.plan, selectedId) : indentOp(view.plan, selectedId)
    if (op) perform(view, [op])
  } else if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault()
    requestRemoveMany(view)
  }
})

// ---- chain view
// The read-only todo chain of an ultraplan feature in the session's repo. It keeps its own canvas, view and
// state; chart, svgEl and the other plan globals stay null while it is shown, so no plan handler acts.

const CHAIN_POLL_MS = 4000
const CHAIN_TAG_H = 16
const CHAIN_PLAN_STATUS = { todo: 'pending', in_progress: 'in_progress', done: 'completed', blocked: 'blocked', skipped: 'skipped', unknown: 'pending' }
const CHAIN_STATUS_LABELS = { active: 'Active', complete: 'Complete', unknown: 'Unknown' }
const CHAIN_MODES = [
  ['plan', 'Plan'],
  ['chain', 'Chain'],
]

// Per session: the last answer of /api/chains, and what the person chose to look at.
const chainData = new Map()
const chainUi = new Map()
// Pan and zoom per session and chain.
const chainViews = new Map()
const chainTouched = new Set()
// The newest /api/chains request per session: an older answer that arrives later is dropped.
const chainSeq = new Map()
const chainInFlight = new Set()
// A redraw that arrives while a pointer is down on the chain waits for the gesture to end.
let chainPointerDown = false
let chainRedrawPending = false
let chainShown = false
let chainNow = null
let chainDrawnKey = null
let chainLayoutNow = null
// The box of the todo in play (this session's, else running, else next ready): the first view centres it.
let chainFocusBox = null
let chainViewKey = ''
let chainViewportEl = null
let chainZoom = null
let chainHeadKey = ''
let chainInspectorKey = ''
let chainFetchedFor = null

const chainUiOf = id => {
  if (!chainUi.has(id)) chainUi.set(id, { mode: 'plan', slug: null, selected: null })

  return chainUi.get(id)
}

const chainActive = id => chainLayout !== null && (chainData.get(id)?.chains.length ?? 0) > 0 && chainUiOf(id).mode === 'chain'

const listOf = value => (Array.isArray(value) ? value : [])

// A chain's change key, stringified once per fetched chain: render runs on every event and must not
// serialise the whole chain each time. A refetch parses new chain objects, so it gets new keys.
const chainKeys = new WeakMap()
const chainKeyOf = chain => {
  if (!chainKeys.has(chain)) chainKeys.set(chain, JSON.stringify(chain))

  return chainKeys.get(chain)
}

// Null unless the answer has the shape the page draws.
const parseChains = text => {
  try {
    const json = JSON.parse(text)
    if (json === null || typeof json !== 'object' || !Array.isArray(json.chains)) return null
    const chains = json.chains.filter(chain => chain !== null && typeof chain === 'object' && typeof chain.slug === 'string' && Array.isArray(chain.todos))

    return { text, branch: typeof json.branch === 'string' ? json.branch : null, chains, truncated: json.truncated === true }
  } catch {
    return null
  }
}

// Non-200 or bad JSON means no chains; a network error keeps what the page has.
const fetchChains = async id => {
  const seq = (chainSeq.get(id) ?? 0) + 1
  chainSeq.set(id, seq)
  chainInFlight.add(id)
  let next = null
  try {
    const response = await fetch(`/api/chains/${encodeURIComponent(id)}`)
    // A server error or a dropped connection keeps what is shown; the next poll tries again.
    if (response.status >= 500) return
    if (response.ok) next = parseChains(await response.text())
  } catch {
    return
  } finally {
    if (chainSeq.get(id) === seq) chainInFlight.delete(id)
  }
  if (chainSeq.get(id) !== seq) return
  if ((chainData.get(id)?.text ?? null) === (next?.text ?? null)) return
  if (next === null) chainData.delete(id)
  else chainData.set(id, next)
  render()
}

// The person's choice, else the chain of the session's branch, else the first active one, else the first.
const pickChain = (id, data) => {
  const chosen = data.chains.find(chain => chain.slug === chainUiOf(id).slug)
  if (chosen) return chosen
  const branch = data.branch ?? ''
  const byBranch = data.chains
    .filter(chain => branch === `feat/${chain.slug}` || branch.startsWith(`feat/${chain.slug}-`))
    .sort((a, b) => b.slug.length - a.slug.length)[0]

  return byBranch ?? data.chains.find(chain => chain.status === 'active') ?? data.chains[0]
}

const sessionsOnTodo = (chain, todoId) => {
  const map = chain.todoSessions
  if (map === null || typeof map !== 'object' || !Object.hasOwn(map, todoId)) return []

  return listOf(map[todoId]).filter(id => typeof id === 'string')
}

const setChainMode = (id, mode) => {
  if (editing !== null) closeEditor(true)
  chainUiOf(id).mode = mode
  if (mode === 'chain') void fetchChains(id)
  render()
}

// The Plan/Chain control and the chain header replace the plan title row while the chain is shown.
const buildModeControl = refs => {
  refs.mode = el('div', 'segmented mode-toggle')
  refs.mode.setAttribute('role', 'radiogroup')
  refs.mode.setAttribute('aria-label', 'View')
  refs.mode.hidden = true
  for (const [value, text] of CHAIN_MODES) {
    const choice = button(text, 'segment', () => setChainMode(headKeySession(), value))
    choice.dataset.mode = value
    choice.setAttribute('role', 'radio')
    refs.mode.append(choice)
  }
  refs.chainHead = el('div', 'chain-head')
  refs.chainHead.hidden = true
}

const syncHeadMode = view => {
  const refs = headRefs
  if (refs === null || refs.mode === undefined) return
  const has = chainLayout !== null && (chainData.get(view.sessionId)?.chains.length ?? 0) > 0
  const on = chainActive(view.sessionId)
  refs.mode.hidden = !has
  for (const choice of refs.mode.children) choice.setAttribute('aria-checked', String(choice.dataset.mode === (on ? 'chain' : 'plan')))
  refs.main.hidden = on
  refs.chainHead.hidden = !on
}

const chainTodoLabel = (chain, id) => {
  const todo = chain.todos.find(item => item.id === id)

  return todo ? `${todo.id} ${todo.title}` : id
}

const updateChainHead = (view, data, chain, chainJson) => {
  const refs = headRefs
  const key = `${view.sessionId}|${data.chains.map(item => item.slug).join(',')}|${data.truncated}|${chainJson}`
  if (key === chainHeadKey) return
  chainHeadKey = key
  const top = el('div', 'chain-top')
  top.append(el('span', 'chain-title', chain.title || chain.slug))
  top.append(el('span', `chain-chip ${chain.status}`, CHAIN_STATUS_LABELS[chain.status] ?? 'Unknown'))
  if (data.chains.length > 1) {
    const select = el('select', 'chain-select')
    select.setAttribute('aria-label', 'Chain')
    for (const item of data.chains) {
      const option = el('option', '', item.slug)
      option.value = item.slug
      select.append(option)
    }
    select.value = chain.slug
    select.addEventListener('change', () => {
      const ui = chainUiOf(view.sessionId)
      ui.slug = select.value
      ui.selected = null
      render()
      headEl.querySelector('.chain-select')?.focus()
    })
    top.append(select)
  }
  const meta = el('div', 'chain-meta')
  meta.append(el('span', 'chain-slug', chain.slug))
  if (chain.branch || chain.base) meta.append(el('span', '', `${chain.branch || '?'} -> ${chain.base || '?'}`))
  if (chain.source?.label) meta.append(el('span', '', chain.source.label))
  if (data.truncated) meta.append(el('span', '', 'Truncated: some chains are not shown'))
  const progress = chain.progress ?? { done: 0, skipped: 0, total: 0 }
  const total = Math.max(0, progress.total - progress.skipped)
  const line = el('div', 'chain-progress')
  const count = el('span', 'count', `${progress.done}/${total}`)
  const bars = el('div', 'progress')
  bars.append(bar(progress.done, total, view.accent), count)
  line.append(bars)
  const running = listOf(chain.current)[0]
  const next = listOf(chain.ready)[0]
  if (running !== undefined) line.append(el('span', 'chain-next', `Running: ${chainTodoLabel(chain, running)}`))
  else if (next !== undefined) line.append(el('span', 'chain-next', `Next: ${chainTodoLabel(chain, next)}`))
  refs.chainHead.replaceChildren(top, meta, line)
}

const chainStatusLine = (todo, chain, done) => {
  const unmet = listOf(todo.needs).filter(id => !done.has(id))
  const ready = listOf(chain.ready).includes(todo.id)
  if (todo.status === 'done') return ['Done', todo.pr === null || todo.pr === undefined ? '' : `#${todo.pr}`, todo.date ?? ''].filter(Boolean).join(' ')
  if (todo.status === 'in_progress') return todo.pr ? `In progress #${todo.pr}` : 'In progress'
  if (todo.status === 'blocked') return todo.reason ? `Blocked: ${todo.reason}` : 'Blocked'
  if (todo.status === 'skipped') return todo.reason ? `Skipped: ${todo.reason}` : 'Skipped'
  if (todo.status === 'todo') return ready ? 'Ready' : unmet.length > 0 ? `Waiting on ${unmet.join(', ')}` : 'Waiting'

  return todo.statusText || 'Unknown'
}

const drawTodo = (box, todo, chain, done) => {
  const planStatus = CHAIN_PLAN_STATUS[todo.status] ?? 'pending'
  const ready = todo.status === 'todo' && listOf(chain.ready).includes(todo.id)
  const ui = chainUiOf(chainNow.view.sessionId)
  const group = svg('g', { class: `step ${planStatus}${ready ? ' ready' : ''}${ui.selected === todo.id ? ' selected' : ''}`, 'data-todo': todo.id })
  group.append(svg('rect', { class: 'ring', x: box.x - 3, y: box.y - 3, width: box.w + 6, height: box.h + 6, rx: 11 }))
  group.append(svg('rect', { class: 'body', x: box.x, y: box.y, width: box.w, height: box.h, rx: 8 }))
  if (todo.status === 'in_progress') group.append(svg('rect', { class: 'tint', x: box.x, y: box.y, width: box.w, height: box.h, rx: 8 }))
  const left = box.x + CHAIN_PAD + 4
  group.append(drawGlyph(planStatus, left + 6, box.y + CHAIN_PAD + 9))
  const sizeText = typeof todo.size === 'string' ? todo.size : ''
  group.append(svg('text', { class: 'chain-id', x: left + 20, y: box.y + CHAIN_PAD + LINE_HEIGHT * 0.8 }, todo.id))
  if (sizeText !== '') {
    const w = Math.ceil(measureTag(sizeText)) + 12
    const tagX = box.x + box.w - CHAIN_PAD - 4 - w
    group.append(svg('rect', { class: 'tag', x: tagX, y: box.y + CHAIN_PAD, width: w, height: 18, rx: 4 }))
    group.append(svg('text', { class: 'owner-label', x: tagX + 6, y: box.y + CHAIN_PAD + 12.5, 'font-size': OWNER_LABEL_FONT }, sizeText))
  }
  box.lines.forEach((text, index) => {
    group.append(svg('text', { class: 'title', x: left, y: box.y + CHAIN_PAD + LINE_HEIGHT * (index + 1.8) }, text))
  })
  const dotted = sessionsOnTodo(chain, todo.id).length > 0
  const inner = box.w - (left - box.x) - CHAIN_PAD - (dotted ? 18 : 0)
  group.append(svg('text', { class: 'sub', x: left, y: box.y + CHAIN_PAD + LINE_HEIGHT * (box.lines.length + 1.8) }, truncate(chainStatusLine(todo, chain, done), inner, measure)))
  if (chain.sessionTodo === todo.id) {
    const w = Math.ceil(measureTag('This session')) + 12
    group.append(svg('rect', { class: 'chain-mine', x: box.x + 10, y: box.y - CHAIN_TAG_H / 2 - 1, width: w, height: CHAIN_TAG_H, rx: 4 }))
    group.append(svg('text', { class: 'chain-mine-text', x: box.x + 16, y: box.y + 3.5, 'font-size': OWNER_LABEL_FONT }, 'This session'))
  }
  if (dotted) {
    // Coloured like the first session's stripe in the list, so the dot names who is on it.
    group.append(svg('circle', { class: 'chain-dot', cx: box.x + box.w - 12, cy: box.y + box.h - 12, r: 8, fill: colorOf(sessionsOnTodo(chain, todo.id)[0]) }))
    group.append(svg('text', { class: 'chain-dot-text', x: box.x + box.w - 12, y: box.y + box.h - 8.5, 'text-anchor': 'middle' }, String(sessionsOnTodo(chain, todo.id).length)))
  }

  return group
}

const applyChainView = view => {
  const next = chainLayoutNow === null ? view : clampView(view, chainLayoutNow, canvasArea())
  if (chainLayoutNow !== null) chainViews.set(chainViewKey, next)
  chainViewportEl?.setAttribute('transform', `translate(${next.x} ${next.y}) scale(${next.k})`)
}

const fitChain = (layout, key, floor = FIT_MIN, focus = null) => {
  const { width, height } = chartEl.getBoundingClientRect()
  const usable = height - FIT_PADDING * 2 - (composerEl.hidden ? 0 : COMPOSER_RESERVE)
  const fill = Math.min((width - FIT_PADDING * 2) / layout.width, usable / layout.height)
  const k = Math.min(FIT_MAX, Math.max(floor, fill))
  let x = (width - layout.width * k) / 2
  let y = layout.height * k <= usable ? FIT_PADDING + (usable - layout.height * k) / 2 : FIT_PADDING
  // A long chain does not fit at a readable size: centre the todo in play, not the middle of the chain,
  // and keep the chain's edges from leaving a gap at the canvas edge.
  if (focus !== null && layout.width * k > width - FIT_PADDING * 2) {
    x = Math.min(FIT_PADDING, Math.max(width - FIT_PADDING - layout.width * k, width / 2 - (focus.x + focus.w / 2) * k))
  }
  if (focus !== null && layout.height * k > usable) {
    y = Math.min(FIT_PADDING, Math.max(FIT_PADDING + usable - layout.height * k, FIT_PADDING + usable / 2 - (focus.y + focus.h / 2) * k))
  }
  const next = { k, x, y }
  chainViews.set(key, next)
  chainTouched.delete(key)
  applyChainView(next)
}

// Pan by drag, zoom by wheel or pinch, click selects a todo.
const attachChainInteraction = (node, key) => {
  const pointers = new Map()
  let pinchStart = null
  let gesture = null
  const zoomAt = (clientX, clientY, factor) => {
    const v = chainViews.get(key)
    const rect = node.getBoundingClientRect()
    const px = clientX - rect.left
    const py = clientY - rect.top
    const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.k * factor))
    const ratio = k / v.k
    chainViews.set(key, { k, x: px - (px - v.x) * ratio, y: py - (py - v.y) * ratio })
    chainTouched.add(key)
    applyChainView(chainViews.get(key))
  }
  chainZoom = factor => {
    const rect = node.getBoundingClientRect()
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor)
  }
  node.addEventListener('wheel', event => {
    event.preventDefault()
    const action = wheelAction(event)
    if (action.kind === 'none') return
    if (action.kind === 'zoom') {
      zoomAt(event.clientX, event.clientY, action.factor)

      return
    }
    const v = chainViews.get(key)
    chainViews.set(key, { ...v, x: v.x + action.dx })
    chainTouched.add(key)
    applyChainView(chainViews.get(key))
  }, { passive: false })
  node.addEventListener('pointerdown', event => {
    if (event.button !== 0) return
    node.setPointerCapture(event.pointerId)
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    node.classList.add('dragging')
    chainPointerDown = true
    if (pointers.size === 1) {
      const hit = event.target.closest('[data-todo]')
      gesture = { todoId: hit ? hit.dataset.todo : null, startX: event.clientX, startY: event.clientY, moved: false }
    } else {
      gesture = { todoId: null, startX: 0, startY: 0, moved: true }
      const [a, b] = [...pointers.values()]
      pinchStart = Math.hypot(a.x - b.x, a.y - b.y)
    }
  })
  node.addEventListener('pointermove', event => {
    const last = pointers.get(event.pointerId)
    if (!last || gesture === null) return
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointers.size === 2 && pinchStart) {
      const [a, b] = [...pointers.values()]
      const distance = Math.hypot(a.x - b.x, a.y - b.y)
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, distance / pinchStart)
      pinchStart = distance

      return
    }
    if (!gesture.moved && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > DRAG_START_PX) gesture.moved = true
    if (!gesture.moved) return
    const v = chainViews.get(key)
    chainViews.set(key, { ...v, x: v.x + event.clientX - last.x, y: v.y + event.clientY - last.y })
    chainTouched.add(key)
    applyChainView(chainViews.get(key))
  })
  const finish = (event, cancelled) => {
    pointers.delete(event.pointerId)
    pinchStart = null
    if (pointers.size > 0) return
    const done = gesture
    gesture = null
    node.classList.remove('dragging')
    chainPointerDown = false
    if (!cancelled && done !== null && !done.moved) selectTodo(done.todoId)
    if (chainRedrawPending) {
      chainRedrawPending = false
      render()
    }
  }
  node.addEventListener('pointerup', event => finish(event, false))
  node.addEventListener('pointercancel', event => finish(event, true))
}

const drawChain = (view, chain, key) => {
  chainDrawnKey = key
  chainPointerDown = false
  chainRedrawPending = false
  chartEl.replaceChildren()
  chainViewportEl = null
  chainZoom = null
  chainLayoutNow = null
  chainViewKey = `${view.sessionId}|${chain.slug}`
  if (chain.todos.length === 0) {
    chartEl.append(el('div', 'empty', 'This chain has no todos.'))

    return
  }
  const layout = chainLayout.layoutChain(chain.todos, measure)
  chainLayoutNow = layout
  // The first view centres on the work: this session's todo, the running or ready one, the first
  // unfinished one, else the last todo (a finished chain opens on how it landed).
  const focusId =
    chain.sessionTodo ??
    listOf(chain.current)[0] ??
    listOf(chain.ready)[0] ??
    chain.todos.find(todo => todo.status !== 'done' && todo.status !== 'skipped')?.id ??
    chain.todos.at(-1)?.id ??
    null
  chainFocusBox = layout.boxes.find(box => box.id === focusId) ?? null
  const doneIds = new Set(chain.todos.filter(todo => todo.status === 'done' || todo.status === 'skipped').map(todo => todo.id))
  const byId = new Map(chain.todos.map(todo => [todo.id, todo]))
  const node = svg('svg', { role: 'img', 'aria-label': chain.title || chain.slug, tabindex: 0 })
  const defs = svg('defs')
  const marker = svg('marker', { id: 'chain-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto' })
  marker.append(svg('path', { class: 'arrow', d: 'M0 0 L10 5 L0 10 z' }))
  const pattern = svg('pattern', { id: 'chain-dots', width: 16, height: 16, patternUnits: 'userSpaceOnUse' })
  pattern.append(svg('circle', { class: 'dot', cx: 1, cy: 1, r: 1 }))
  defs.append(marker, pattern)
  chainViewportEl = svg('g')
  const frame = svg('g', { class: 'frame' })
  const label = svg('text', { class: 'frame-label', x: FRAME_INSET + 4, y: FRAME_INSET - 6 }, chain.slug)
  frame.append(frameRect(layout, 'chain-dots'), svg('rect', { class: 'frame-box', x: FRAME_INSET, y: FRAME_INSET, width: layout.width - FRAME_INSET * 2, height: layout.height - FRAME_INSET * 2, rx: 14 }), label)
  chainViewportEl.append(frame)
  for (const edge of layout.edges) {
    const d = edge.points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join(' ')
    chainViewportEl.append(svg('path', { class: edge.back ? 'edge back' : 'edge', d, 'marker-end': 'url(#chain-arrow)' }))
  }
  for (const box of layout.boxes) {
    const todo = byId.get(box.id)
    if (todo) chainViewportEl.append(drawTodo(box, todo, chain, doneIds))
  }
  node.append(defs, chainViewportEl)
  chartEl.append(node)
  if (!chainViews.has(chainViewKey)) fitChain(layout, chainViewKey, FIT_MIN, chainFocusBox)
  else applyChainView(chainViews.get(chainViewKey))
  attachChainInteraction(node, chainViewKey)
  const tools = el('div', 'canvas-tools')
  const tool = (d, text, run) =>
    iconButton(d, text, 'tool', () => {
      run()
      node.focus()
    })
  tools.append(
    tool(ICONS.zoomIn, withKey('Zoom in', 'zoom-in'), () => chainZoom?.(1.2)),
    tool(ICONS.zoomOut, withKey('Zoom out', 'zoom-out'), () => chainZoom?.(1 / 1.2)),
    tool(ICONS.fit, withKey('Fit to view', 'fit'), () => fitChain(layout, chainViewKey, FIT_BUTTON_MIN)),
  )
  chartEl.append(tools)
}

const selectTodo = todoId => {
  if (chainNow === null) return
  chainUiOf(chainNow.view.sessionId).selected = todoId
  for (const node of chartEl.querySelectorAll('[data-todo]')) node.classList.toggle('selected', node.dataset.todo === todoId)
  renderChainInspector()
}

const chainValue = (labelText, text) => {
  const wrap = el('div', 'field')
  wrap.append(el('span', 'label', labelText), el('div', 'chain-value', text))

  return wrap
}

const chainLinks = (labelText, items) => {
  const wrap = el('div', 'field')
  const row = el('div', 'chain-links')
  for (const [text, run] of items) row.append(run === null ? el('span', 'chain-muted', text) : button(text, 'chain-link', run))
  wrap.append(el('span', 'label', labelText), row)

  return wrap
}

const chainLines = (labelText, lines) => {
  const wrap = el('div', 'field')
  const list = el('ul', 'chain-list')
  for (const line of lines) list.append(el('li', '', String(line)))
  wrap.append(el('span', 'label', labelText), list)

  return wrap
}

const sessionChoice = id => {
  const found = sessions.find(session => session.sessionId === id)

  return found ? `${sessionLabel(found)} ${shortId(id)}` : shortId(id)
}

const renderChainInspector = () => {
  const { view, chain } = chainNow
  const ui = chainUiOf(view.sessionId)
  if (ui.selected !== null && !chain.todos.some(todo => todo.id === ui.selected)) ui.selected = null
  const todo = chain.todos.find(item => item.id === ui.selected)
  inspectorEl.hidden = false
  appEl.classList.add('with-inspector')
  const onTodo = todo ? sessionsOnTodo(chain, todo.id) : []
  const key = `${view.sessionId}|${chain.slug}|${ui.selected}|${chainKeyOf(chain)}|${onTodo.map(sessionChoice).join(',')}`
  if (key === chainInspectorKey) return
  chainInspectorKey = key
  const topBar = el('div', 'insp-bar')
  topBar.append(el('div', 'save-line', todo ? todo.id : 'Chain'))
  if (todo) topBar.append(iconButton(ICONS.remove, 'Close', 'icon-btn', () => selectTodo(null)))
  const body = el('div', 'insp-body')
  if (todo === undefined) {
    body.append(el('div', 'chain-insp-title', chain.title || chain.slug))
    if (chain.goal) body.append(chainValue('Goal', chain.goal))
    const decisions = listOf(chain.decisions)
    if (decisions.length > 0) body.append(chainLines('Decisions', decisions))
    const log = listOf(chain.log)
    if (log.length > 0) body.append(chainLines('Log', log))
    const backlog = listOf(chain.backlog)
    if (backlog.length > 0) body.append(chainLines('Backlog', backlog))
  } else {
    body.append(el('div', 'chain-insp-title', todo.title))
    body.append(chainValue('Status', todo.statusText || todo.status))
    const needs = listOf(todo.needs)
    if (todo.needsAll === true) body.append(chainValue('Needs', 'Every other todo'))
    else {
      const items = needs.map(id => [id, () => selectTodo(id)])
      for (const id of listOf(todo.needsUnknown)) items.push([`${id} (unknown)`, null])
      body.append(chainLinks('Needs', items.length > 0 ? items : [['None', null]]))
    }
    for (const [labelText, value] of [['Size', todo.size], ['Scope', todo.scope], ['Files', todo.files], ['Done when', todo.doneWhen], ['Verify', todo.verify]]) {
      if (typeof value === 'string' && value !== '') body.append(chainValue(labelText, value))
    }
    if (onTodo.length > 0) {
      body.append(chainLinks('Sessions', onTodo.map(id => [sessionChoice(id), () => {
        // The other session opens on the same chain, with this todo selected.
        Object.assign(chainUiOf(id), { mode: 'chain', slug: chain.slug, selected: todo.id })
        location.hash = encodeURIComponent(id)
      }])))
    }
  }
  inspectorEl.replaceChildren(topBar, body)
}

const enterChain = () => {
  chainShown = true
  editing = null
  pendingEdit = null
  chart = null
  svgEl = null
  viewportEl = null
  zoomByCurrent = null
  currentFit = null
  selBarEl = null
  actionsEl = null
  selectedId = null
  selectedIds = new Set()
  confirmMany = false
  inspectorKey = ''
  saveLineEl = null
  inspectorSync = null
  chainDrawnKey = null
  chainInspectorKey = ''
  chainHeadKey = ''
}

const leaveChain = () => {
  chainShown = false
  chainNow = null
  chainDrawnKey = null
  chainLayoutNow = null
  chainViewportEl = null
  chainZoom = null
  chainInspectorKey = ''
  // Plan mode redraws its chart and inspector from scratch.
  drawnJson = null
  inspectorKey = ''
}

// Called by render() when the chain is the mode of the selected session.
const renderChain = view => {
  const id = view.sessionId
  const data = chainData.get(id)
  const chain = pickChain(id, data)
  if (!chainShown) enterChain()
  drawnJson = null
  const wantedKey = `${id}|${editable(view)}|${view.state}`
  if (headKey !== wantedKey || headRefs === null) {
    headKey = wantedKey
    buildHead(view)
    chainHeadKey = ''
  }
  updateHead(view)
  syncHeadMode(view)
  const chainJson = chainKeyOf(chain)
  chainNow = { view, chain }
  updateChainHead(view, data, chain, chainJson)
  const key = `${id}|${chain.slug}|${chainJson}`
  // The inspector first: it narrows the canvas, and the first fit must measure the final width.
  renderChainInspector()
  if (key === chainDrawnKey) return
  // Rebuilding the canvas mid-gesture would drop the node under the pointer and end the pan.
  if (chainPointerDown && chainViewKey === `${id}|${chain.slug}`) chainRedrawPending = true
  else drawChain(view, chain, key)
}

document.addEventListener('keydown', event => {
  if (!chainShown || event.key !== 'Escape' || helpOpen()) return
  if (event.target instanceof Element && event.target.closest('input, textarea, select')) return
  selectTodo(null)
})

const pollChains = () => {
  if (document.visibilityState !== 'visible') return
  const id = selectedSession()?.sessionId
  if (id !== undefined && !chainInFlight.has(id)) void fetchChains(id)
}
setInterval(() => {
  if (chainShown) pollChains()
}, CHAIN_POLL_MS)
// Off the chain view the chains are looked for now and then, so a new feature shows its control.
setInterval(() => {
  if (!chainShown) pollChains()
}, TICK_MS)
document.addEventListener('visibilitychange', () => {
  if (chainShown) pollChains()
})
// ---- list, render, connect

// Clearing every ended session asks first, in the list itself.
let confirmClear = false
let listNotice = ''

// The list is rebuilt on every event and tick; keep keyboard focus and scroll across it.
// On the narrow strip the list scrolls and the selected row can sit out of view. Bring it in once per
// selection, not on every redraw, so the person's own scrolling is left alone.
let revealedSession = null
const revealSelected = () => {
  const row = listEl.querySelector('.item.selected')
  const id = selectedSession()?.sessionId ?? null
  if (id === null) revealedSession = null
  if (!(row instanceof HTMLElement) || id === revealedSession) return
  revealedSession = id
  row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

const renderList = () => {
  const active = document.activeElement
  const focusKey = active instanceof HTMLElement && listEl.contains(active) ? active.dataset.focusKey : undefined
  const { scrollTop, scrollLeft } = listEl
  renderListRows()
  listEl.scrollTop = scrollTop
  listEl.scrollLeft = scrollLeft
  revealSelected()
  if (!focusKey) return
  const restore = key => listEl.querySelector(`[data-focus-key="${CSS.escape(key)}"]`)
  let target = restore(focusKey)
  if (!target && (focusKey === 'clear-keep' || focusKey === 'clear-yes')) target = restore('clear')
  if (!target && (focusKey.startsWith('remove:') || focusKey.startsWith('item:'))) target = listEl.querySelector('.item.selected') ?? listEl.querySelector('.item')
  target?.focus({ preventScroll: true })
}

const renderListRows = () => {
  listEl.replaceChildren()
  if (listNotice !== '') {
    const notice = el('div', 'list-notice', listNotice)
    notice.setAttribute('role', 'status')
    listEl.append(notice)
  }
  if (sessions.length === 0) {
    listEl.append(el('div', 'empty', 'No sessions yet. Start Claude Code with the todo-list mod.'))

    return
  }
  const current = selectedSession()
  const now = Date.now()
  const { shown, hidden, more } = listed()
  if (hidden === 0) showInactive = false
  // Clear removes every ended session, so it is offered only while all of them are listed.
  const endedCount = sessions.filter(session => session.state === 'ended').length
  const clearable = showInactive && endedCount > 0
  if (!clearable) confirmClear = false
  if (!shown.some(session => session.state === 'live')) listEl.append(el('div', 'empty', 'No active sessions.'))
  let group = null
  let toggled = false
  for (const session of shown) {
    const label = STATE_LABELS[session.state] ?? 'Ended'
    const ended = session.state === 'ended'
    if (session.state !== 'live' && !toggled) {
      toggled = true
      if (showInactive || more > 0) listEl.append(inactiveToggle(more))
    }
    if (label !== group) {
      group = label
      const head = el('div', 'list-head')
      head.append(el('span', '', label))
      if (ended && clearable) head.append(...clearEndedControls(endedCount))
      listEl.append(head)
    }
    const { done, total } = progressOf(session)
    const wrap = el('div', `item-wrap${ended ? ' ended' : ''}`)
    const selected = session === current
    const item = el('button', `item${session.state === 'live' ? ' live' : ''}${session.state === 'inactive' ? ' inactive' : ''}${ended ? ' ended' : ''}${selected ? ' selected' : ''}`)
    item.type = 'button'
    item.dataset.focusKey = `item:${session.sessionId}`
    if (selected) item.setAttribute('aria-current', 'true')
    item.style.setProperty('--accent', session.accent)
    item.style.setProperty('--session', colorOf(session.sessionId))
    item.addEventListener('click', () => {
      location.hash = encodeURIComponent(session.sessionId)
    })
    const top = el('div', 'row')
    top.append(el('span', 'mark'), el('span', 'name', sessionLabel(session)), el('span', 'time', relativeTime(session.updatedAt, now)))
    const meta = el('div', 'meta')
    meta.append(el('span', 'sid', shortId(session.sessionId)))
    if (session.name) meta.append(el('span', 'where', session.project))
    if (total > 0) meta.append(el('span', 'count', `${done}/${total}`))
    item.append(top, meta)
    wrap.append(item)
    if (ended) {
      const remove = iconButton(ICONS.remove, `Remove ${sessionLabel(session)}`, 'icon-btn item-remove', () => removeSession(session.sessionId))
      remove.dataset.focusKey = `remove:${session.sessionId}`
      wrap.append(remove)
    }
    listEl.append(wrap)
  }
  if (!toggled && more > 0) listEl.append(inactiveToggle(more))
}

const inactiveToggle = count => {
  const row = el('div', 'list-head list-toggle')
  const toggle = button(showInactive ? 'Hide inactive' : `Show ${count} inactive`, 'list-action', () => {
    showInactive = !showInactive
    confirmClear = false
    renderList()
  })
  toggle.dataset.focusKey = 'toggle-inactive'
  toggle.setAttribute('aria-expanded', String(showInactive))
  row.append(toggle)

  return row
}

const clearEndedControls = count => {
  if (!confirmClear) {
    const clear = button('Clear', 'list-action', () => {
      confirmClear = true
      renderList()
      listEl.querySelector('.list-action.danger-text')?.focus()
    })
    clear.dataset.focusKey = 'clear'

    return [clear]
  }
  const ask = el('span', 'list-confirm', `Remove ${count}?`)
  const yes = button('Remove', 'list-action danger-text', () => {
    confirmClear = false
    void clearEnded()
  })
  yes.dataset.focusKey = 'clear-yes'
  const keep = button('Keep', 'list-action', () => {
    confirmClear = false
    renderList()
  })
  keep.dataset.focusKey = 'clear-keep'

  return [ask, yes, keep]
}

// A POST the server guards with the login cookie, Origin and the CSRF token; retried once with a fresh token.
const postAction = async (path, body = {}) => {
  const attempt = async force =>
    fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TLV-CSRF': await csrf(force) }, body: JSON.stringify(body) })
  let response = await attempt(false)
  if (response.status === 403) response = await attempt(true)
  const reply = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(reply.error ?? `The viewer answered ${response.status}`)

  return reply
}

// Drops removed sessions at once; the next event from the server confirms it.
const forget = ids => {
  sessions = sessions.filter(session => !ids.has(session.sessionId))
  for (const id of ids) {
    edits.delete(id)
    views.delete(id)
    touched.delete(id)
    drawnBreaks.delete(id)
  }
  if (ids.has(hashId())) history.replaceState(null, '', location.pathname)
  render()
}

const removeSession = async id => {
  listNotice = ''
  try {
    await postAction(`/api/sessions/${encodeURIComponent(id)}/remove`)
    forget(new Set([id]))
  } catch (error) {
    listNotice = `Not removed: ${error instanceof Error ? error.message : 'Could not reach the viewer'}`
    renderList()
  }
}

const clearEnded = async () => {
  listNotice = ''
  const ended = new Set(sessions.filter(session => session.state === 'ended').map(session => session.sessionId))
  try {
    await postAction('/api/clear-ended')
    forget(ended)
  } catch (error) {
    listNotice = `Not cleared: ${error instanceof Error ? error.message : 'Could not reach the viewer'}`
    renderList()
  }
}

// Copies text from `textOf()` and shows a check for a moment.
const copyButton = (d, className, label, textOf) => {
  const node = button('', className)
  node.setAttribute('aria-label', label)
  node.title = label
  if (d === '') node.append(el('span', '', ''))
  else node.append(iconSvg(d))
  node.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(textOf())
    } catch {
      return
    }
    node.classList.add('copied')
    node.setAttribute('aria-label', 'Copied')
    setTimeout(() => {
      node.classList.remove('copied')
      node.setAttribute('aria-label', label)
    }, 1200)
  })

  return node
}

// Draws the list always, and the header and chart only when the selected session's record changed
// or another session was picked. Never rebuilds the chart under a drag.
const render = () => {
  renderList()
  const raw = selectedSession()
  const view = raw ? displayOf(raw) : null
  if (view && view.sessionId !== chainFetchedFor) {
    chainFetchedFor = view.sessionId
    void fetchChains(view.sessionId)
  }
  // The chain view keeps its own canvas: the plan chart is left alone while it is shown.
  if (view && chainActive(view.sessionId)) return renderChain(view)
  if (chainShown) leaveChain()
  // With no session to draw, the key is which empty message shows, so the first render and a switch
  // between "no sessions" and "none active" both draw it.
  const emptyText = sessions.length === 0 ? 'No sessions yet. Start Claude Code with the todo-list mod.' : 'No active sessions.'
  const json = view ? JSON.stringify(view) : `empty:${emptyText}`
  const id = view ? view.sessionId : null
  if (id === drawnId && json === drawnJson) {
    if (view) {
      updateHead(view)
      updateSaveLine(view)
      syncHeadMode(view)
    }

    return
  }
  if ((dragging || editing !== null) && id === drawnId) {
    redrawAfterDrag = true

    return
  }
  if (id !== drawnId) {
    selectedId = null
    selectedIds = new Set()
    confirmMany = false
  }
  drawnId = id
  drawnJson = json
  if (!view) {
    headEl.replaceChildren()
    addHelpOnlyBar()
    headRefs = null
    headKey = ''
    chart = null
    editing = null
    pendingEdit = null
    selBarEl = null
    composerEl.replaceChildren()
    composerEl.hidden = true
    chartEl.replaceChildren(el('div', 'empty', emptyText))
    renderInspector()

    return
  }
  const wantedKey = `${view.sessionId}|${editable(view)}|${view.state}`
  if (headKey !== wantedKey || headRefs === null) {
    headKey = wantedKey
    buildHead(view)
  }
  updateHead(view)
  syncHeadMode(view)
  drawChart(view)
  renderInspector()
}

const renderAll = () => {
  render()
}

const setSessions = list => {
  sessions = sorted(list)
  for (const id of [...views.keys()]) {
    if (!sessions.some(session => session.sessionId === id)) {
      views.delete(id)
      touched.delete(id)
      drawnBreaks.delete(id)
    }
  }
  for (const id of [...chainData.keys(), ...chainUi.keys(), ...chainSeq.keys()]) {
    if (sessions.some(session => session.sessionId === id)) continue
    chainData.delete(id)
    chainUi.delete(id)
    chainSeq.delete(id)
    chainInFlight.delete(id)
    for (const key of [...chainViews.keys()]) if (key.startsWith(`${id}|`)) chainViews.delete(key)
    for (const key of [...chainTouched]) if (key.startsWith(`${id}|`)) chainTouched.delete(key)
  }
  for (const session of sessions) reconcile(session.sessionId)
  render()
}

// A page cannot raise its own tab or window, so while it is not the focused window (a background tab,
// or a browser window behind the terminal) it flashes its title until the person looks at it.
let flashTimer = null
const flashTitle = () => {
  if (flashTimer !== null || document.hasFocus()) return
  const normal = document.title
  let alt = false
  const stop = () => {
    clearInterval(flashTimer)
    flashTimer = null
    document.title = normal
    document.removeEventListener('visibilitychange', onShown)
    window.removeEventListener('focus', onShown)
  }
  const onShown = () => {
    if (!document.hidden && document.hasFocus()) stop()
  }
  flashTimer = setInterval(() => {
    alt = !alt
    document.title = alt ? 'Plan ready' : normal
  }, 1000)
  document.addEventListener('visibilitychange', onShown)
  window.addEventListener('focus', onShown)
}

// `ensure --focus` switched this page to a session. The list shows the open session even when the
// inactive ones are hidden, so selecting it through the hash is enough.
// The event's nonce is sent back so the server knows a live page took it; without that confirmation
// the plugin opens a new tab instead.
const focusSession = (id, nonce) => {
  if (typeof id !== 'string' || id === '') return
  location.hash = encodeURIComponent(id)
  window.focus()
  flashTitle()
  if (typeof nonce === 'string') postAction('/api/focus-ack', { nonce }).catch(() => undefined)
}

const connect = () => {
  const source = new EventSource('/events')
  source.addEventListener('focus', event => {
    try {
      const data = JSON.parse(event.data)
      focusSession(data.session, data.nonce)
    } catch {
      // A malformed event is ignored.
    }
  })
  source.addEventListener('sessions', event => {
    try {
      setSessions(JSON.parse(event.data))
    } catch {
      // A malformed event is ignored; the next one replaces it.
    }
  })
  source.onerror = () => {
    // EventSource retries by itself unless the browser closed it (a 401 does that): then ask once
    // why, and show the way in on 401, or start over.
    if (source.readyState !== EventSource.CLOSED) return
    fetch('/api/sessions')
      .then(response => {
        if (response.status === 401) showLocked()
        else setTimeout(connect, RECONNECT_MS)
      })
      .catch(() => setTimeout(connect, RECONNECT_MS))
  }
}

const showLocked = () => {
  listEl.replaceChildren()
  headEl.replaceChildren()
  composerEl.replaceChildren()
  composerEl.hidden = true
  headRefs = null
  headKey = ''
  chart = null
  editing = null
  pendingEdit = null
  selBarEl = null
  inspectorEl.hidden = true
  chartEl.replaceChildren(el('div', 'empty', LOCKED_TEXT))
}

window.addEventListener('hashchange', render)
// The colours are baked into the list, the header and the chain dots: draw them again on a scheme change.
darkScheme.addEventListener('change', () => {
  drawnJson = null
  chainDrawnKey = null
  render()
})
// The canvas changes size when the inspector opens or closes (or the window resizes): refit unless the
// person has panned or zoomed since the last fit.
let lastChartSize = ''
let lastInspectorOpen = false
new ResizeObserver(() => {
  const { width, height } = chartEl.getBoundingClientRect()
  const size = `${Math.round(width)}x${Math.round(height)}`
  if (size === lastChartSize) return
  lastChartSize = size
  // The inspector opening or closing must not move the steps under the cursor: a refit there turns
  // the second click of a double-click into a click somewhere else. The canvas keeps its left edge.
  const inspectorOpen = !inspectorEl.hidden
  const inspectorToggled = inspectorOpen !== lastInspectorOpen
  lastInspectorOpen = inspectorOpen
  if (inspectorToggled) return
  if (chainShown) {
    if (chainLayoutNow === null) return
    if (!chainTouched.has(chainViewKey)) fitChain(chainLayoutNow, chainViewKey, FIT_MIN, chainFocusBox)
    else applyChainView(chainViews.get(chainViewKey))

    return
  }
  if (chart === null || dragging) return
  const id = chart.view.sessionId
  // A wider or shorter canvas can fit the plan better in other columns: draw it again, not mid-edit.
  if (editing === null && layoutPlan(chart.view.plan.nodes, measure, planRoom()).breaks !== chart.layout.breaks) {
    drawnJson = null
    render()

    return
  }
  // A view the person moved is kept, only pulled back inside the new canvas; not while a title is being
  // typed, since applyView closes the editor (a touch keyboard resizes the canvas as it opens).
  if (touched.has(id)) {
    if (editing === null) applyView(views.get(id))
  }
  else fitView(chart.layout, id)
}).observe(chartEl)
setInterval(renderList, TICK_MS)
// Answers and timeouts for edits in flight arrive by time as well as by update.
setInterval(() => {
  let changed = false
  for (const session of sessions) changed = reconcile(session.sessionId) || changed
  if (changed) render()
}, 1000)
connect()
