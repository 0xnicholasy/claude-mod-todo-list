#!/usr/bin/env node
// Local web viewer for the todo-list mod. Serves every session's plan snapshot as a live flowchart.
// Zero dependencies, Node 18+. Listens on 127.0.0.1 only; pages and data need the one-time login code.
//
//   node server.mjs --ensure --dir <snapshot dir> [--focus <session id>]   start the server if needed, print {"url":"..."}
//     (or {"focused":true,"port":N} when --focus switched a page that is already open)
//   node server.mjs --serve  --dir <snapshot dir>   run the server in the foreground

import { spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readChains } from './chains.mjs'
import { DEFAULT_SETTINGS, readSettings, writeSettings } from './settings.mjs'

export const APP_NAME = 'todo-list-viewer'
export const DEFAULT_PORT = 47390
export const PORT_ENV = 'TODO_LIST_VIEWER_PORT'
export const COOKIE_PREFIX = 'tlv_'
export const MASTER_HEADER = 'x-tlv-master'
export const CODE_TTL_MS = 120 * 1000
export const MAX_CODES = 20
export const MAX_WEB_SESSIONS = 50
export const MAX_INBOX_LINES = 500
export const MAX_INBOX_BYTES = 1024 * 1024
export const MAX_FILE_BYTES = 512 * 1024
export const INACTIVE_AFTER_MS = 6 * 60 * 60 * 1000
export const HIDE_AFTER_MS = 24 * 60 * 60 * 1000
export const DELETE_AFTER_MS = 7 * 24 * 60 * 60 * 1000
export const ABANDON_AFTER_MS = 30 * 24 * 60 * 60 * 1000
export const IDLE_EXIT_MS = 30 * 60 * 1000
export const MAX_CLIENTS = 20
export const DEFAULT_ACCENT = '#d97757'
// Bumped when the viewer's wire contract changes. Health reports it, and `ensure` replaces a running
// server that reports another one, so an old read-only server never keeps serving the builder page.
export const PROTOCOL = 7
export const MAX_BODY_BYTES = 64 * 1024
const MAX_SETTINGS_BYTES = 4 * 1024
const MAX_FOCUS_BYTES = 1024
// How long a page has to confirm a focus event, and how many pages (newest first) are tried. A page
// that cannot run script (a frozen background tab, a dead socket not yet closed) never confirms, so
// the next one is tried, and with none confirmed a new tab is opened instead.
const FOCUS_ACK_MS = 700
const FOCUS_TRIES = 2
const FOCUS_NONCE = /^[A-Za-z0-9_-]{16,64}$/
// How long an oversized request's socket stays open after the 413 so the client can read it.
const CLOSE_GRACE_MS = 200
export const MAX_OPS = 50
export const MAX_DETAIL = 2000
export const MAX_DONE_WHEN = 400
export const CSRF_HEADER = 'x-tlv-csrf'
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const OP_NAMES = ['add', 'update', 'remove', 'move', 'setTitle', 'approve', 'message']
const OWNERS = ['claude', 'user', 'both']
const APPROVAL_STATES = ['none', 'draft', 'approved']
const MAX_ACK_RESULTS = 20
const POLL_MS = 2000
const DEBOUNCE_MS = 150
const HEARTBEAT_MS = 15000
const IDLE_CHECK_MS = 60000
const HEALTH_TIMEOUT_MS = 1000
const ENSURE_WAIT_MS = 5000
const STOP_WAIT_MS = 2000

const VIEWER_DIR = path.dirname(fileURLToPath(import.meta.url))

const readVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(VIEWER_DIR, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}
export const VERSION = readVersion()

// The only files the server hands out, by URL path. The URL never picks a path on disk. `/` is the
// page itself and is answered separately because it needs the login cookie.
export const STATIC_FILES = {
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/bounds.mjs': { file: 'bounds.mjs', type: 'text/javascript; charset=utf-8' },
  '/chain-layout.mjs': { file: 'chain-layout.mjs', type: 'text/javascript; charset=utf-8' },
  '/keys.mjs': { file: 'keys.mjs', type: 'text/javascript; charset=utf-8' },
  '/locked.css': { file: 'locked.css', type: 'text/css; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
  '/layout.mjs': { file: 'layout.mjs', type: 'text/javascript; charset=utf-8' },
  '/ops.mjs': { file: 'ops.mjs', type: 'text/javascript; charset=utf-8' },
  '/sessions.mjs': { file: 'sessions.mjs', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
}

export const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
}

const LOCKED_PAGE =
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Plans</title><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="stylesheet" href="/locked.css"><body><p>Open the viewer with /todo web or the Open button in the Plan pane in Claude Code.</p></body></html>'

export const dirHashOf = dir => createHash('sha256').update(dir).digest('hex').slice(0, 16)

// Accepts the Host header of a request that really went to this server: 127.0.0.1 or localhost on
// its port. Anything else (a DNS-rebinding page, a proxy) is refused.
export const isAllowedHost = (host, port) => host === `127.0.0.1:${port}` || host === `localhost:${port}`

// Constant-time comparison of two strings of any length.
export const tokenMatches = (given, token) => {
  if (typeof given !== 'string' || typeof token !== 'string' || token === '') return false
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(token).digest()

  return timingSafeEqual(a, b)
}

const cookieOf = (header, name) => {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at !== -1 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }

  return undefined
}

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const STATUSES = ['pending', 'in_progress', 'completed', 'blocked', 'skipped']
const PHASES = ['idle', 'working', 'tool', 'permission', 'question', 'compacting', 'interrupted', 'error']
const str = value => (typeof value === 'string' ? value : undefined)

const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : undefined)
const count = value => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0)

const cleanNode = (node, v2) => {
  if (!isRecord(node) || typeof node.id !== 'string' || typeof node.title !== 'string' || !STATUSES.includes(node.status)) return null
  const parentId = typeof node.parentId === 'string' ? node.parentId : null

  return {
    id: node.id,
    parentId,
    title: node.title,
    status: node.status,
    ...(str(node.activeForm) !== undefined ? { activeForm: node.activeForm } : {}),
    ...(str(node.note) !== undefined ? { note: node.note } : {}),
    ...(node.parallel === true ? { parallel: true } : {}),
    ...(v2
      ? {
          ...(clip(node.detail, MAX_DETAIL) ? { detail: clip(node.detail, MAX_DETAIL) } : {}),
          ...(clip(node.doneWhen, MAX_DONE_WHEN) ? { doneWhen: clip(node.doneWhen, MAX_DONE_WHEN) } : {}),
          owner: OWNERS.includes(node.owner) ? node.owner : 'claude',
          ...(node.editedBy === 'claude' || node.editedBy === 'user' ? { editedBy: node.editedBy } : {}),
          ...(Number.isFinite(node.order) ? { order: node.order } : {}),
          ...(node.addedAfterApproval === true ? { addedAfterApproval: true } : {}),
        }
      : {}),
  }
}

const cleanApproval = value => {
  if (!isRecord(value) || !APPROVAL_STATES.includes(value.state)) return { state: 'none', approvedRev: 0, approvedAt: 0 }

  return { state: value.state, approvedRev: count(value.approvedRev), approvedAt: count(value.approvedAt) }
}

// One result the mod wrote in an ack file: the page matches it to the seq its POST returned.
const cleanResult = value => {
  if (!isRecord(value) || !Number.isInteger(value.seq) || value.seq < 1 || typeof value.ok !== 'boolean') return null

  return {
    seq: value.seq,
    ok: value.ok,
    ...(value.ok === false ? { error: (str(value.error) ?? 'Rejected').slice(0, 300) } : {}),
    ...(value.ok === true && str(value.warning) ? { warning: value.warning.slice(0, 300) } : {}),
  }
}

// A snapshot the viewer can draw, checked field by field: a bad accent becomes the default, a bad
// node is dropped, and only a record without a usable id, time or plan is refused (null). Version 1
// (no builder fields) is read-only; version 2 carries the builder fields.
export const sanitizeSnapshot = value => {
  if (!isRecord(value) || (value.v !== 1 && value.v !== 2)) return null
  if (typeof value.sessionId !== 'string' || !SESSION_ID.test(value.sessionId)) return null
  if (!Number.isFinite(value.updatedAt) || !isRecord(value.plan) || !Array.isArray(value.plan.nodes) || !isRecord(value.activity)) return null
  const activity = value.activity
  const v2 = value.v === 2
  const ended = value.ended === true

  return {
    v: value.v,
    sessionId: value.sessionId,
    cwd: str(value.cwd) ?? '',
    project: str(value.project) ?? '',
    name: (str(value.name) ?? '').slice(0, 120),
    startedAt: Number.isFinite(value.startedAt) ? value.startedAt : value.updatedAt,
    updatedAt: value.updatedAt,
    ended,
    accent: typeof value.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.accent) ? value.accent : DEFAULT_ACCENT,
    plan: {
      title: str(value.plan.title) ?? '',
      nodes: value.plan.nodes.map(node => cleanNode(node, v2)).filter(node => node !== null),
      ...(v2 ? { rev: count(value.plan.rev), approval: cleanApproval(value.plan.approval) } : {}),
    },
    activity: {
      phase: PHASES.includes(activity.phase) ? activity.phase : 'idle',
      ...(str(activity.tool) !== undefined ? { tool: activity.tool } : {}),
      ...(str(activity.detail) !== undefined ? { detail: activity.detail } : {}),
      subagents: Array.isArray(activity.subagents) ? activity.subagents.filter(item => typeof item === 'string') : [],
    },
    approvalRequired: v2 && value.approvalRequired === true,
    idle: v2 && value.idle === true,
    canEdit: v2 && value.canEdit === true && !ended,
    ...(v2 && cleanSettings(value.settings) !== null ? { settings: cleanSettings(value.settings) } : {}),
    ...(v2 && cleanResult(value.lastAck) !== null ? { lastAck: cleanResult(value.lastAck) } : {}),
  }
}

// The four boolean settings a session reports; anything else, or a missing key, drops the whole record.
// panelPosition is a string setting that older sessions do not report: kept when valid, left out otherwise.
const SNAPSHOT_SETTING_KEYS = ['approval', 'enforce', 'openBuilder', 'autoOpenPane']
const cleanSettings = value => {
  if (typeof value !== 'object' || value === null) return null
  if (!SNAPSHOT_SETTING_KEYS.every(key => typeof value[key] === 'boolean')) return null
  const position = value.panelPosition === 'auto' || value.panelPosition === 'bottom' ? { panelPosition: value.panelPosition } : {}

  return { ...Object.fromEntries(SNAPSHOT_SETTING_KEYS.map(key => [key, value[key]])), ...position }
}

export const isSnapshot = value => sanitizeSnapshot(value) !== null

// live, inactive (no tombstone but silent for 6 hours: a crash, a closed terminal) or ended.
export const stateOf = (record, now) => {
  if (record.ended === true) return 'ended'

  return now - record.updatedAt > INACTIVE_AFTER_MS ? 'inactive' : 'live'
}

// Splits records into what to show (with `state`) and what to delete. By age of updatedAt: anything is
// hidden after a day; an ended session is deleted after a week. A session that never ended is kept for 30
// days, since an idle live one and a crashed one look the same, then deleted as abandoned.
export const isAbandoned = (record, now) => now - record.updatedAt > ABANDON_AFTER_MS

export const filterSessions = (records, now) => {
  const show = []
  const remove = []
  for (const record of records) {
    const age = now - record.updatedAt
    if ((age > DELETE_AFTER_MS && record.ended === true) || isAbandoned(record, now)) remove.push(record)
    else if (age <= HIDE_AFTER_MS) show.push({ ...record, state: stateOf(record, now) })
  }

  return { show, remove }
}

const ACK_SUFFIX = '.ack.json'
const INBOX_SUFFIX = '.inbox.jsonl'
const ackFile = (dir, id) => path.join(dir, `${id}${ACK_SUFFIX}`)
const inboxFile = (dir, id) => path.join(dir, `${id}${INBOX_SUFFIX}`)

const listFiles = dir => fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile())
// Snapshot files only: an ack file is also `*.json` but is not a plan.
const listJson = dir => listFiles(dir).filter(entry => entry.name.endsWith('.json') && !entry.name.endsWith(ACK_SUFFIX))

// The ack the mod wrote for a session: { seq, results }, empty when there is none or it is unreadable.
export const readAck = (dir, id) => {
  const empty = { seq: 0, results: [] }
  try {
    const file = ackFile(dir, id)
    if (fs.statSync(file).size > MAX_FILE_BYTES) return empty
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(parsed)) return empty
    const results = (Array.isArray(parsed.results) ? parsed.results : []).map(cleanResult).filter(item => item !== null).slice(-MAX_ACK_RESULTS)

    return { seq: Number.isInteger(parsed.seq) && parsed.seq > 0 ? parsed.seq : 0, results }
  } catch {
    return empty
  }
}

const readInboxLines = (dir, id) => {
  try {
    return fs.readFileSync(inboxFile(dir, id), 'utf8').split('\n').filter(line => line !== '')
  } catch {
    return []
  }
}

const seqOfLine = line => {
  try {
    const parsed = JSON.parse(line)

    return isRecord(parsed) && Number.isInteger(parsed.seq) ? parsed.seq : 0
  } catch {
    return 0
  }
}

// Drops the inbox lines the mod has acked (seq <= ack.seq). Written to a temp file and renamed, so the
// mod never reads half a file. A line that is not valid JSON is dropped with the acked ones.
export const compactInbox = (dir, id) => {
  const acked = readAck(dir, id).seq
  if (acked === 0) return false
  const lines = readInboxLines(dir, id)
  const keep = lines.filter(line => seqOfLine(line) > acked)
  if (keep.length === lines.length) return false
  const file = inboxFile(dir, id)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, keep.length === 0 ? '' : `${keep.join('\n')}\n`, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch {
    fs.rmSync(tmp, { force: true })

    return false
  }

  return true
}

export const compactAllInboxes = dir => {
  try {
    for (const entry of listFiles(dir)) {
      if (entry.name.endsWith(ACK_SUFFIX)) compactInbox(dir, entry.name.slice(0, -ACK_SUFFIX.length))
    }
  } catch {
    // The folder is gone; nothing to compact.
  }
}

// The mod applies a batch only when its seq is at most this far past the last one it applied
// (MAX_SEQ_JUMP in hooks/edits.ts; keep the two equal).
const MAX_SEQ_JUMP = 1000

// The next seq for a session: one past the highest seen in the inbox, the ack and this process's count.
// A seq too far past the ack is ignored, so one forged huge seq in the inbox cannot push every later
// edit out of the range the mod applies.
const nextSeq = (dir, id, counters, lines) => {
  const acked = readAck(dir, id).seq
  const within = seq => (seq <= acked + MAX_SEQ_JUMP ? seq : 0)
  let last = Math.max(acked, within(counters.get(id) ?? 0))
  for (const line of lines) last = Math.max(last, within(seqOfLine(line)))
  counters.set(id, last + 1)

  return last + 1
}

// What changes when a snapshot or ack file changes: name, size and mtime of each `*.json`.
const signatureOf = dir => {
  try {
    return listFiles(dir)
      .filter(entry => entry.name.endsWith('.json'))
      .map(entry => {
        const stat = fs.statSync(path.join(dir, entry.name))

        return `${entry.name}:${stat.size}:${stat.mtimeMs}`
      })
      .sort()
      .join('|')
  } catch {
    return ''
  }
}

// Parses the snapshot files, caching by directory signature so an unchanged folder is not read again.
// `read(now)` applies the time rules (state, hide, delete) on each call.
export const createSessionStore = dir => {
  let cachedSignature = null
  let parsed = []
  const parse = () => {
    const entries = []
    let names
    try {
      names = listJson(dir)
    } catch {
      return entries
    }
    for (const entry of names) {
      const file = path.join(dir, entry.name)
      try {
        if (fs.statSync(file).size > MAX_FILE_BYTES) continue
        const record = sanitizeSnapshot(JSON.parse(fs.readFileSync(file, 'utf8')))
        if (record === null) continue
        const ack = readAck(dir, record.sessionId)
        const lastAck = ack.results.at(-1) ?? record.lastAck
        entries.push({ record: { ...record, acks: ack.results, ...(lastAck === undefined ? {} : { lastAck }) }, file })
      } catch {
        // A half-written or foreign file is skipped.
      }
    }

    return entries
  }

  return {
    // Forgets the directory signature so the next read parses the folder again.
    invalidate: () => {
      cachedSignature = null
    },
    read: now => {
      const signature = signatureOf(dir)
      if (signature !== cachedSignature) {
        parsed = parse()
        cachedSignature = signature
      }
      const { show, remove } = filterSessions(parsed.map(entry => entry.record), now)
      if (remove.length > 0) {
        // Both removers re-read the snapshot, so a session resumed or written since the parse is spared.
        for (const record of remove) {
          if (record.ended === true) removeEndedSession(dir, record.sessionId)
          else removeAbandonedSession(dir, record.sessionId, now)
        }
        cachedSignature = null
      }

      return show
    },
  }
}

export const readSessions = (dir, now) => createSessionStore(dir).read(now)

const send = (res, status, type, body, head = false, extra = {}) => {
  res.writeHead(status, { ...SECURITY_HEADERS, ...extra, 'Content-Type': type })
  res.end(head ? undefined : body)
}

// True when nothing has used the viewer for IDLE_EXIT_MS: no open page and no live session that
// updated recently.
const idleFor = (clientCount, lastClientAt, startedAt, store, now) => {
  if (clientCount > 0) return false
  if (now - Math.max(lastClientAt, startedAt) < IDLE_EXIT_MS) return false

  return !store.read(now).some(record => record.state === 'live' && now - record.updatedAt < IDLE_EXIT_MS)
}

const isIndex = value => Number.isInteger(value) && value >= 0
const isParent = value => value === null || typeof value === 'string'

// The shape of one op, checked lightly: the mod validates the content and allocates every id.
const opProblem = op => {
  if (!isRecord(op) || !OP_NAMES.includes(op.op)) return 'Unknown op'
  if (op.op === 'add') return isParent(op.parent) && isRecord(op.node) && typeof op.node.title === 'string' && (op.index === undefined || isIndex(op.index)) ? null : 'Bad add'
  if (op.op === 'update') return typeof op.id === 'string' && isRecord(op.patch) ? null : 'Bad update'
  if (op.op === 'remove') return typeof op.id === 'string' ? null : 'Bad remove'
  if (op.op === 'move') return typeof op.id === 'string' && isParent(op.parent) && isIndex(op.index) ? null : 'Bad move'
  if (op.op === 'setTitle') return typeof op.title === 'string' ? null : 'Bad setTitle'
  if (op.op === 'approve') return Number.isInteger(op.rev) && op.rev >= 0 ? null : 'Bad approve'

  return typeof op.text === 'string' && op.text.length > 0 && op.text.length <= 2000 ? null : 'Bad message'
}

// Null when `body` is { baseRev, ops } with 1..MAX_OPS well-shaped ops, else the reason.
export const opsProblem = body => {
  if (!isRecord(body) || !Number.isInteger(body.baseRev) || body.baseRev < 0) return 'Bad baseRev'
  if (!Array.isArray(body.ops) || body.ops.length < 1 || body.ops.length > MAX_OPS) return `ops must hold 1 to ${MAX_OPS} items`
  for (const op of body.ops) {
    const problem = opProblem(op)
    if (problem !== null) return problem
  }

  return null
}

// Reads <id>.json (size-capped) and returns the sanitized snapshot, or null when it is missing, too
// big or invalid.
export const readEndedSnapshot = (dir, id) => {
  try {
    const file = path.join(dir, `${id}.json`)
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null

    return sanitizeSnapshot(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

// Deletes an ended session's snapshot, inbox and ack files, and returns true. The snapshot is read
// again right before the unlinks: if the session was resumed since the caller's check (the mod
// rewrites <id>.json with ended:false), nothing is deleted and false is returned. The snapshot goes
// first so a resume after the final check loses at most queued inbox edits; a resume landing between
// the re-read and the first unlink (microseconds) loses its snapshot until the mod writes it again.
// The edit counter is kept: should the session be resumed while this server
// runs, its seq keeps rising past what the mod applied. `read` is injectable for tests.
const unlinkSession = (dir, id) => {
  for (const file of [path.join(dir, `${id}.json`), inboxFile(dir, id), ackFile(dir, id)]) {
    try {
      fs.unlinkSync(file)
    } catch {
      // Already gone.
    }
  }
}

export const removeEndedSession = (dir, id, read = readEndedSnapshot) => {
  const session = read(dir, id)
  if (session === null || session.sessionId !== id || session.ended !== true) return false
  unlinkSession(dir, id)

  return true
}

// Deletes a session that never ended and has not written for ABANDON_AFTER_MS (a crash or a killed
// terminal), with its inbox and ack files, and returns true. Like removeEndedSession it re-reads the
// snapshot first: a session that wrote since the caller's check is spared and false is returned.
export const removeAbandonedSession = (dir, id, now, read = readEndedSnapshot) => {
  const session = read(dir, id)
  if (session === null || session.sessionId !== id || !isAbandoned(session, now)) return false
  unlinkSession(dir, id)

  return true
}

// Starts the server. `port: 0` takes any free port, and a taken port falls back to one. Resolves
// { server, port, master, csrf, close, idle }. `master` is the secret kept in viewer.json: it only
// asks for one-time login codes. A browser holds a random session id instead, never the master.
export const startServer = ({
  dir,
  port = DEFAULT_PORT,
  viewerDir = VIEWER_DIR,
  now = () => Date.now(),
  master = randomBytes(32).toString('base64url'),
  csrf = randomBytes(32).toString('base64url'),
  version = VERSION,
  pid = process.pid,
  readSnapshot = readEndedSnapshot,
}) =>
  new Promise((resolve, reject) => {
    const clients = new Set()
    const store = createSessionStore(dir)
    const dirHash = dirHashOf(dir)
    const startedAt = now()
    let lastClientAt = startedAt
    let lastBroadcast = ''
    let boundPort = 0
    let debounce = null
    let lastSignature = signatureOf(dir)
    let watcher = null
    const timers = []
    const counters = new Map()
    // One-time login codes (code -> expiry) and the browser session ids they were traded for.
    const codes = new Map()
    const webSessions = new Set()

    const mintCode = () => {
      const at = now()
      for (const [code, expires] of codes) if (expires <= at) codes.delete(code)
      while (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value)
      const code = randomBytes(24).toString('base64url')
      codes.set(code, at + CODE_TTL_MS)

      return code
    }
    // Trades a code for a session id. A code works once, whatever happens next.
    const redeemCode = given => {
      if (typeof given !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(given) || !codes.has(given)) return null
      const expires = codes.get(given)
      codes.delete(given)
      if (expires <= now()) return null
      while (webSessions.size >= MAX_WEB_SESSIONS) webSessions.delete(webSessions.values().next().value)
      const sid = randomBytes(32).toString('base64url')
      webSessions.add(sid)

      return sid
    }

    const sessionsJson = () => JSON.stringify(store.read(now()))
    const authed = req => {
      const given = cookieOf(req.headers.cookie, `${COOKIE_PREFIX}${boundPort}`)

      return typeof given === 'string' && given !== '' && webSessions.has(given)
    }

    const broadcast = () => {
      debounce = null
      if (clients.size === 0) return
      const body = sessionsJson()
      if (body === lastBroadcast) return
      lastBroadcast = body
      for (const client of clients) client.write(`event: sessions\ndata: ${body}\n\n`)
    }
    const schedule = () => {
      if (debounce === null) debounce = setTimeout(broadcast, DEBOUNCE_MS)
    }

    // A queued edit: checks the request, then appends one line to the session's inbox. The mod reads the
    // inbox and answers in the ack file. Every check runs before the body is trusted for anything.
    const failWith = (res, status, error, extra = {}) => send(res, status, 'application/json', JSON.stringify({ error }), false, extra)
    // The checks every state-changing POST passes, in this order: the login cookie (401), the Origin
    // (403) and the CSRF header (403). Answers and returns false when one fails.
    const guardWrite = (req, res) => {
      if (!authed(req)) failWith(res, 401, 'Unauthorized')
      else if (req.headers.origin !== `http://${req.headers.host}`) failWith(res, 403, 'Forbidden origin')
      else if (!tokenMatches(req.headers[CSRF_HEADER], csrf)) failWith(res, 403, 'Bad CSRF token')
      else return true

      return false
    }

    const finishRemoval = (res, removed) => {
      store.invalidate()
      schedule()

      return send(res, 200, 'application/json', JSON.stringify({ removed }))
    }

    // POST /api/focus-ack: the page that took a focus event confirms it with the event's nonce. The
    // usual write checks apply; an unknown or late nonce is answered 404 and changes nothing.
    const handleFocusAck = (req, res) => {
      if (!guardWrite(req, res)) return undefined
      let text = ''
      let tooBig = false
      req.setEncoding('utf8')
      req.on('data', chunk => {
        text += chunk
        if (text.length > MAX_FOCUS_BYTES) {
          tooBig = true
          text = ''
          req.destroy()
        }
      })
      req.on('end', () => {
        if (tooBig) return undefined
        let body = null
        try {
          body = JSON.parse(text)
        } catch {
          body = null
        }
        if (!isRecord(body) || typeof body.nonce !== 'string' || !FOCUS_NONCE.test(body.nonce)) return failWith(res, 400, 'Bad nonce')
        const confirm = focusWaits.get(body.nonce)
        if (confirm === undefined) return failWith(res, 404, 'Unknown nonce')
        confirm()

        return send(res, 200, 'application/json', '{"ok":true}')
      })
      req.on('error', () => undefined)

      return undefined
    }

    // POST /api/sessions/<id>/remove: removes one ended session. The body is ignored.
    const handleRemove = (req, res, id) => {
      if (!guardWrite(req, res)) return undefined
      req.resume()
      if (!SESSION_ID.test(id)) return failWith(res, 400, 'Bad session id')
      const session = readSnapshot(dir, id)
      if (session === null || session.sessionId !== id) return failWith(res, 404, 'Unknown session')
      if (!session.ended) return failWith(res, 409, 'The session has not ended')
      // Checked again inside removeEndedSession: the session may have been resumed since the read above.
      if (!removeEndedSession(dir, id, readSnapshot)) return failWith(res, 409, 'The session has not ended')

      return finishRemoval(res, 1)
    }

    // POST /api/clear-ended: removes every ended session in the folder. The body is ignored.
    const handleClearEnded = (req, res) => {
      if (!guardWrite(req, res)) return undefined
      req.resume()
      let removed = 0
      let names = []
      try {
        names = listJson(dir)
      } catch {
        names = []
      }
      for (const entry of names) {
        const id = entry.name.slice(0, -'.json'.length)
        if (!SESSION_ID.test(id)) continue
        const session = readSnapshot(dir, id)
        if (session === null || session.sessionId !== id || !session.ended) continue
        if (removeEndedSession(dir, id, readSnapshot)) removed += 1
      }

      return finishRemoval(res, removed)
    }

    const handleOps = (req, res, id) => {
      const fail = (status, error, extra = {}) => failWith(res, status, error, extra)
      if (!guardWrite(req, res)) return undefined
      if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) return fail(415, 'Content-Type must be application/json')
      if (!SESSION_ID.test(id)) return fail(400, 'Bad session id')
      const declared = Number(req.headers['content-length'])
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        req.resume()

        return fail(413, 'Body too large', { Connection: 'close' })
      }
      const chunks = []
      let size = 0
      let over = false
      req.on('data', chunk => {
        if (over) return
        size += chunk.length
        if (size <= MAX_BODY_BYTES) {
          chunks.push(chunk)

          return
        }
        // Answer at once and stop reading. Closing the socket with unread data resets the connection and can drop
        // the 413 before the client reads it, so there is no Connection: close here: the paused request keeps the
        // socket open and it is destroyed a moment after the 413 has gone out.
        over = true
        chunks.length = 0
        req.pause()
        res.once('finish', () => setTimeout(() => req.destroy(), CLOSE_GRACE_MS).unref())
        fail(413, 'Body too large')
      })
      req.on('error', () => {})
      req.on('end', () => {
        if (over) return undefined
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return fail(400, 'Body is not JSON')
        }
        const problem = opsProblem(body)
        if (problem !== null) return fail(400, problem)
        let session = null
        try {
          session = sanitizeSnapshot(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')))
        } catch {
          session = null
        }
        if (session === null || session.sessionId !== id) return fail(404, 'Unknown session')
        if (session.ended) return fail(409, 'The session has ended')
        if (!session.canEdit) return fail(409, 'This session cannot be edited')
        try {
          const lines = readInboxLines(dir, id)
          let bytes = 0
          try {
            bytes = fs.statSync(inboxFile(dir, id)).size
          } catch {
            bytes = 0
          }
          if (lines.length >= MAX_INBOX_LINES || bytes >= MAX_INBOX_BYTES) return fail(429, 'Claude Code has not picked up your edits')
          const seq = nextSeq(dir, id, counters, lines)
          const file = inboxFile(dir, id)
          fs.appendFileSync(file, `${JSON.stringify({ seq, at: now(), baseRev: body.baseRev, ops: body.ops })}\n`, { mode: 0o600 })
          fs.chmodSync(file, 0o600)

          return send(res, 202, 'application/json', JSON.stringify({ seq }))
        } catch {
          return fail(500, 'Could not queue the edit')
        }
      })

      return undefined
    }

    // POST /api/settings: the full settings object, validated and clamped, written atomically to
    // <config>/todo-list/settings.json. The usual write checks and a body cap apply.
    const handleSettings = (req, res) => {
      if (!guardWrite(req, res)) return undefined
      if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) return failWith(res, 415, 'Content-Type must be application/json')
      const declared = Number(req.headers['content-length'])
      if (Number.isFinite(declared) && declared > MAX_SETTINGS_BYTES) {
        req.resume()

        return failWith(res, 413, 'Body too large', { Connection: 'close' })
      }
      const chunks = []
      let size = 0
      let over = false
      req.on('data', chunk => {
        if (over) return
        size += chunk.length
        if (size <= MAX_SETTINGS_BYTES) {
          chunks.push(chunk)

          return
        }
        over = true
        chunks.length = 0
        req.pause()
        res.once('finish', () => setTimeout(() => req.destroy(), CLOSE_GRACE_MS).unref())
        failWith(res, 413, 'Body too large')
      })
      req.on('error', () => {})
      req.on('end', () => {
        if (over) return undefined
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return failWith(res, 400, 'Body is not JSON')
        }
        if (typeof body !== 'object' || body === null || Array.isArray(body)) return failWith(res, 400, 'Body must be an object')
        try {
          return send(res, 200, 'application/json', JSON.stringify({ settings: writeSettings(dir, body), defaults: DEFAULT_SETTINGS }))
        } catch {
          return failWith(res, 500, 'Could not save the settings')
        }
      })

      return undefined
    }

    // `ensure` asks for a code here. Only a process that read viewer.json knows the master; a browser
    // page cannot send the custom header cross-origin, and Origin must be absent.
    const handleLoginCode = (req, res) => {
      const fail = (status, error) => send(res, status, 'application/json', JSON.stringify({ error }))
      const remote = req.socket.remoteAddress
      if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return fail(403, 'Loopback only')
      if (req.headers.origin !== undefined) return fail(403, 'Forbidden origin')
      if (!tokenMatches(req.headers[MASTER_HEADER], master)) return fail(403, 'Bad master secret')
      req.resume()

      return send(res, 200, 'application/json', JSON.stringify({ code: mintCode() }))
    }

    // Focus events waiting for a page to confirm them: nonce -> resolve.
    const focusWaits = new Map()
    // Sends the focus event to one page and waits for its confirmation. True when it confirmed in time.
    const focusOne = (client, session) =>
      new Promise(resolve => {
        const nonce = randomBytes(16).toString('base64url')
        const timer = setTimeout(() => {
          focusWaits.delete(nonce)
          resolve(false)
        }, FOCUS_ACK_MS)
        focusWaits.set(nonce, () => {
          clearTimeout(timer)
          focusWaits.delete(nonce)
          resolve(true)
        })
        try {
          client.write(`event: focus\ndata: ${JSON.stringify({ session, nonce })}\n\n`)
        } catch {
          // A socket that broke under the write never confirms; the timer answers false.
        }
      })

    // `ensure --focus` asks here to switch the newest open page to a session. The check is the
    // login-code one (loopback, no Origin, master secret); the body is {"session": "<id>"}. The
    // newest page is tried first; `pages` is 1 when a page confirmed the switch, else 0.
    const handleFocus = (req, res) => {
      const fail = (status, error) => send(res, status, 'application/json', JSON.stringify({ error }))
      const remote = req.socket.remoteAddress
      if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return fail(403, 'Loopback only')
      if (req.headers.origin !== undefined) return fail(403, 'Forbidden origin')
      if (!tokenMatches(req.headers[MASTER_HEADER], master)) return fail(403, 'Bad master secret')
      let text = ''
      let tooBig = false
      req.setEncoding('utf8')
      req.on('data', chunk => {
        text += chunk
        if (text.length > MAX_FOCUS_BYTES) {
          tooBig = true
          text = ''
          req.destroy()
        }
      })
      req.on('end', () => {
        if (tooBig) return undefined
        let body = null
        try {
          body = JSON.parse(text)
        } catch {
          body = null
        }
        if (!isRecord(body) || typeof body.session !== 'string' || !SESSION_ID.test(body.session)) return fail(400, 'Bad session id')
        const session = body.session
        void (async () => {
          const newestFirst = [...clients].reverse().slice(0, FOCUS_TRIES)
          let confirmed = false
          for (const client of newestFirst) {
            if (!clients.has(client)) continue
            if (await focusOne(client, session)) {
              confirmed = true
              break
            }
          }
          send(res, 200, 'application/json', JSON.stringify({ pages: confirmed ? 1 : 0 }))
        })()

        return undefined
      })
      req.on('error', () => undefined)

      return undefined
    }

    const server = http.createServer((req, res) => {
      if (!isAllowedHost(req.headers.host, boundPort)) return send(res, 403, 'text/plain; charset=utf-8', 'Forbidden')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname
      if (req.method === 'POST' && pathname === '/api/login-code') return handleLoginCode(req, res)
      if (req.method === 'POST' && pathname === '/api/focus') return handleFocus(req, res)
      if (req.method === 'POST' && pathname === '/api/focus-ack') return handleFocusAck(req, res)
      const opsRoute = /^\/api\/sessions\/([^/]+)\/ops$/.exec(pathname)
      if (req.method === 'POST' && opsRoute !== null) {
        let id = ''
        try {
          id = decodeURIComponent(opsRoute[1])
        } catch {
          id = ''
        }

        return handleOps(req, res, id)
      }
      if (req.method === 'POST' && pathname === '/api/settings') return handleSettings(req, res)
      if (req.method === 'POST' && pathname === '/api/clear-ended') return handleClearEnded(req, res)
      const removeRoute = /^\/api\/sessions\/([^/]+)\/remove$/.exec(pathname)
      if (req.method === 'POST' && removeRoute !== null) {
        let id = ''
        try {
          id = decodeURIComponent(removeRoute[1])
        } catch {
          id = ''
        }

        return handleRemove(req, res, id)
      }
      // The POST-only routes answer any other method with 405, a GET included.
      if (pathname === '/api/clear-ended' || pathname === '/api/focus-ack' || /^\/api\/sessions\/[^/]+\/(?:remove|ops)$/.test(pathname)) {
        return send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed', false, { Allow: 'POST' })
      }
      // No CORS headers anywhere: a browser preflight (OPTIONS) is refused like any other method.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed', false, { Allow: 'GET, HEAD' })
      }
      const head = req.method === 'HEAD'
      if (pathname === '/health') {
        return send(res, 200, 'application/json', JSON.stringify({ ok: true, app: APP_NAME, version, protocol: PROTOCOL, dirHash, pid }), head)
      }
      if (pathname === '/') {
        const sid = url.searchParams.has('c') ? redeemCode(url.searchParams.get('c')) : null
        if (sid !== null) {
          return send(res, 302, 'text/plain; charset=utf-8', '', head, {
            Location: '/',
            'Set-Cookie': `${COOKIE_PREFIX}${boundPort}=${sid}; HttpOnly; SameSite=Strict; Path=/`,
          })
        }
        if (!authed(req)) return send(res, 401, 'text/html; charset=utf-8', LOCKED_PAGE, head)

        return fs.readFile(path.join(viewerDir, 'index.html'), (error, data) =>
          error ? send(res, 404, 'text/plain; charset=utf-8', 'Not found', head) : send(res, 200, 'text/html; charset=utf-8', data, head),
        )
      }
      if (pathname === '/api/csrf') {
        if (!authed(req)) return send(res, 401, 'text/plain; charset=utf-8', 'Unauthorized', head)

        return send(res, 200, 'application/json', JSON.stringify({ token: csrf }), head)
      }
      if (pathname === '/api/settings') {
        if (!authed(req)) return send(res, 401, 'text/plain; charset=utf-8', 'Unauthorized', head)

        return send(res, 200, 'application/json', JSON.stringify({ settings: readSettings(dir), defaults: DEFAULT_SETTINGS }), head)
      }
      const chainsRoute = /^\/api\/chains\/([^/]+)$/.exec(pathname)
      if (chainsRoute !== null) {
        if (!authed(req)) return send(res, 401, 'text/plain; charset=utf-8', 'Unauthorized', head)
        let id = ''
        try {
          id = decodeURIComponent(chainsRoute[1])
        } catch {
          id = ''
        }
        const json = (status, body) => send(res, status, 'application/json', JSON.stringify(body), head)
        if (!SESSION_ID.test(id)) return json(400, { error: 'Bad session id' })
        const shown = store.read(now())
        const session = shown.find(item => item.sessionId === id)
        if (session === undefined) return json(404, { error: 'Unknown session' })

        return readChains({ cwd: session.cwd, sessions: shown, maxBytes: MAX_FILE_BYTES }).then(
          result => json(200, result),
          () => json(500, { error: 'Could not read chains' }),
        )
      }
      if (pathname === '/api/sessions' || pathname === '/events') {
        if (!authed(req)) return send(res, 401, 'text/plain; charset=utf-8', 'Unauthorized', head)
        if (pathname === '/api/sessions') return send(res, 200, 'application/json', sessionsJson(), head)
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
        // The newcomer gets the current list alone; what the others were sent stays `lastBroadcast`.
        res.write(`retry: 2000\nevent: sessions\ndata: ${sessionsJson()}\n\n`)
        clients.add(res)
        while (clients.size > MAX_CLIENTS) {
          const oldest = clients.values().next().value
          clients.delete(oldest)
          oldest.end()
        }
        req.on('close', () => {
          clients.delete(res)
          lastClientAt = now()
        })

        return undefined
      }
      const entry = Object.hasOwn(STATIC_FILES, pathname) ? STATIC_FILES[pathname] : undefined
      if (entry === undefined) return send(res, 404, 'text/plain; charset=utf-8', 'Not found', head)

      return fs.readFile(path.join(viewerDir, entry.file), (error, data) =>
        error ? send(res, 404, 'text/plain; charset=utf-8', 'Not found', head) : send(res, 200, entry.type, data, head),
      )
    })

    const close = () =>
      new Promise(done => {
        for (const timer of timers) clearInterval(timer)
        if (debounce !== null) clearTimeout(debounce)
        if (watcher !== null) watcher.close()
        for (const client of clients) client.end()
        server.close(() => done())
        server.closeAllConnections?.()
      })

    server.once('listening', () => {
      boundPort = server.address().port
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        watcher = fs.watch(dir, () => {
          compactAllInboxes(dir)
          schedule()
        })
        watcher.on('error', () => {})
      } catch {
        // The poll below still sees changes.
      }
      timers.push(
        setInterval(() => {
          compactAllInboxes(dir)
          const signature = signatureOf(dir)
          if (signature !== lastSignature) {
            lastSignature = signature
            schedule()
          }
        }, POLL_MS),
        setInterval(() => {
          for (const client of clients) client.write(': keep-alive\n\n')
        }, HEARTBEAT_MS),
      )
      resolve({ server, port: boundPort, master, csrf, close, idle: () => idleFor(clients.size, lastClientAt, startedAt, store, now()) })
    })
    // A taken port falls back to any free one, once.
    let retried = false
    server.on('error', error => {
      if (error.code === 'EADDRINUSE' && port !== 0 && !retried) {
        retried = true
        server.listen(0, '127.0.0.1')
      } else reject(error)
    })
    server.listen(port, '127.0.0.1')
  })

// ---- Command line

const infoFile = dir => path.join(path.dirname(dir), 'viewer.json')

export const readInfo = dir => {
  try {
    const parsed = JSON.parse(fs.readFileSync(infoFile(dir), 'utf8'))

    return isRecord(parsed) && Number.isInteger(parsed.port) ? parsed : null
  } catch {
    return null
  }
}

// viewer.json holds the master secret, so it is private to the user.
export const writeInfo = (dir, info) => {
  const file = infoFile(dir)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, JSON.stringify(info), { mode: 0o600 })
  fs.chmodSync(file, 0o600)
}

const healthOf = port =>
  new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: HEALTH_TIMEOUT_MS }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        text += chunk
      })
      res.on('end', () => {
        try {
          const body = JSON.parse(text)
          resolve(isRecord(body) && body.ok === true && body.app === APP_NAME ? body : null)
        } catch {
          resolve(null)
        }
      })
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
  })

export const urlOf = (port, code) => `http://127.0.0.1:${port}/?c=${code}`

// Asks the running server for a one-time login code with the master secret. Null on any failure.
const requestCode = (port, master) =>
  new Promise(resolve => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/login-code', method: 'POST', timeout: HEALTH_TIMEOUT_MS, headers: { Host: `127.0.0.1:${port}`, [MASTER_HEADER]: master } },
      res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          text += chunk
        })
        res.on('end', () => {
          try {
            const body = JSON.parse(text)
            resolve(res.statusCode === 200 && isRecord(body) && typeof body.code === 'string' ? body.code : null)
          } catch {
            resolve(null)
          }
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
    req.end()
  })
// Asks the running server to switch its newest open page to `session`. Resolves the number of open
// pages, or 0 on any failure.
const requestFocus = (port, master, session) =>
  new Promise(resolve => {
    const payload = JSON.stringify({ session })
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/focus',
        method: 'POST',
        timeout: FOCUS_ACK_MS * FOCUS_TRIES + HEALTH_TIMEOUT_MS,
        headers: { Host: `127.0.0.1:${port}`, [MASTER_HEADER]: master, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          text += chunk
        })
        res.on('end', () => {
          try {
            const body = JSON.parse(text)
            resolve(res.statusCode === 200 && isRecord(body) && Number.isInteger(body.pages) ? body.pages : 0)
          } catch {
            resolve(0)
          }
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(0))
    req.end(payload)
  })

// With a session to focus, a page that is already open is switched to it and no login code is minted.
const reach = async (port, master, focus) => {
  if (focus !== undefined && (await requestFocus(port, master, focus)) > 0) return { port, focused: true }
  const code = await requestCode(port, master)

  return code === null ? null : { port, code }
}

const sleep = ms => new Promise(done => setTimeout(done, ms))

const waitUntilGone = async port => {
  const deadline = Date.now() + STOP_WAIT_MS
  while (Date.now() < deadline && (await healthOf(port)) !== null) await sleep(100)
}

// Finds or starts the viewer for `dir`. A running server is reused only when it is a viewer for this
// very folder (dirHash) of this version and viewer.json holds its master secret. An older version of this
// folder's own server is stopped and replaced. Resolves { port, code } (a one-time login code), { port, focused: true } when `focus` switched an open page, or null.
export const ensure = async (dir, { defaultPort = DEFAULT_PORT, focus } = {}) => {
  const hash = dirHashOf(dir)
  const info = readInfo(dir)
  const ports = [...new Set([info?.port, defaultPort].filter(port => Number.isInteger(port) && port > 0))]
  for (const port of ports) {
    const health = await healthOf(port)
    if (health === null || health.dirHash !== hash) continue
    const owned = info !== null && info.pid === health.pid
    if (health.version === VERSION && health.protocol === PROTOCOL && owned && typeof info.master === 'string') {
      const reached = await reach(port, info.master, focus)
      if (reached !== null) return reached
    }
    if (owned && (health.version !== VERSION || health.protocol !== PROTOCOL)) {
      try {
        process.kill(health.pid, 'SIGTERM')
      } catch {
        // Already gone.
      }
      await waitUntilGone(port)
    }
  }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve', '--dir', dir], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, [PORT_ENV]: String(defaultPort) },
  })
  child.unref()
  const deadline = Date.now() + ENSURE_WAIT_MS
  while (Date.now() < deadline) {
    await sleep(150)
    const fresh = readInfo(dir)
    if (fresh !== null && fresh.pid === child.pid && typeof fresh.master === 'string' && (await healthOf(fresh.port)) !== null) {
      const reached = await reach(fresh.port, fresh.master, focus)
      if (reached !== null) return reached
    }
  }

  return null
}

const serve = async dir => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const wanted = Number(process.env[PORT_ENV])
  let started
  try {
    started = await startServer({ dir, port: Number.isInteger(wanted) && wanted >= 0 ? wanted : DEFAULT_PORT })
  } catch (error) {
    process.stderr.write(`todo-list viewer: ${String(error)}\n`)
    process.exit(1)
  }
  writeInfo(dir, { port: started.port, pid: process.pid, version: VERSION, master: started.master, dirHash: dirHashOf(dir) })
  const stop = async () => {
    const info = readInfo(dir)
    if (info !== null && info.pid === process.pid) fs.rmSync(infoFile(dir), { force: true })
    await started.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  setInterval(() => {
    if (started.idle()) void stop()
  }, IDLE_CHECK_MS)
}

const argValue = name => {
  const at = process.argv.indexOf(name)

  return at === -1 ? undefined : process.argv[at + 1]
}

const main = async () => {
  const given = argValue('--dir')
  if (given === undefined || given === '') {
    process.stderr.write('Usage: server.mjs --ensure|--serve --dir <snapshot dir>\n')
    process.exit(1)
  }
  const dir = path.resolve(given)
  if (process.argv.includes('--serve')) return serve(dir)
  if (process.argv.includes('--ensure')) {
    const focus = argValue('--focus')
    const found = await ensure(dir, { focus: focus !== undefined && SESSION_ID.test(focus) ? focus : undefined })
    if (found === null) {
      process.stderr.write('the viewer server did not answer within 5 seconds\n')
      process.exit(1)
    }
    const out = found.focused === true ? { focused: true, port: found.port } : { url: urlOf(found.port, found.code) }
    process.stdout.write(`${JSON.stringify(out)}\n`)
    process.exit(0)
  }
  process.stderr.write('Usage: server.mjs --ensure|--serve --dir <snapshot dir>\n')
  process.exit(1)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) void main()
