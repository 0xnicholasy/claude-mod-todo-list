import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import {
  ABANDON_AFTER_MS,
  CODE_TTL_MS,
  DELETE_AFTER_MS,
  dirHashOf,
  ensure,
  filterSessions,
  HIDE_AFTER_MS,
  compactInbox,
  INACTIVE_AFTER_MS,
  isAllowedHost,
  MAX_INBOX_LINES,
  PROTOCOL,
  readAck,
  readInfo,
  readEndedSnapshot,
  readSessions,
  removeAbandonedSession,
  removeEndedSession,
  sanitizeSnapshot,
  SECURITY_HEADERS,
  startServer,
  urlOf,
  VERSION,
  writeInfo,
} from './server.mjs'

const NOW = Date.now()
const MASTER = 'test-master-0123456789abcdefghij'
const CSRF = 'test-csrf-0123456789abcdefghijk'
const record = (id, extra = {}) => ({
  v: 1,
  sessionId: id,
  cwd: '/work/app',
  project: 'app',
  startedAt: NOW - 1000,
  updatedAt: NOW,
  ended: false,
  accent: '#d97757',
  plan: { title: 'Plan', nodes: [] },
  activity: { phase: 'idle', subagents: [] },
  ...extra,
})

const request = (port, urlPath, { host = `127.0.0.1:${port}`, method = 'GET', cookie, headers: more = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const headers = { Host: host, ...(cookie ? { Cookie: cookie } : {}), ...more }
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end(body)
  })

const masterHeader = { 'X-TLV-Master': MASTER }
const codeOf = async port => JSON.parse((await request(port, '/api/login-code', { method: 'POST', headers: masterHeader })).body).code
// Trades a fresh one-time code for a session cookie, as the browser does.
const loginCookie = async (port, master = MASTER) => {
  const code = JSON.parse((await request(port, '/api/login-code', { method: 'POST', headers: { 'X-TLV-Master': master } })).body).code
  const got = await request(port, `/?c=${code}`)

  return got.headers['set-cookie'][0].split(';')[0]
}
let COOKIE = ''
const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), name))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// An SSE connection that collects what it receives.
const listen = async (port, cookie = COOKIE) => {
  const chunks = []
  const req = http.get({ host: '127.0.0.1', port, path: '/events', headers: { Host: `127.0.0.1:${port}`, Cookie: cookie } })
  const res = await new Promise(resolve => req.on('response', resolve))
  res.setEncoding('utf8')
  res.on('data', chunk => chunks.push(chunk))

  return { status: res.statusCode, text: () => chunks.join(''), stop: () => req.destroy() }
}

const until = async (check, ms = 5000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline && !check()) await sleep(50)
}

let root
let dir
let running

before(async () => {
  root = temp('todo-viewer-')
  dir = path.join(root, 'sessions')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(record('a')))
  fs.writeFileSync(path.join(root, 'viewer.json'), '{"secret":true}')
  running = await startServer({ dir, port: 0, master: MASTER, csrf: CSRF })
  COOKIE = await loginCookie(running.port)
})

after(async () => {
  await running.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test('the host check accepts only 127.0.0.1 and localhost on the server port', () => {
  assert.equal(isAllowedHost('127.0.0.1:47390', 47390), true)
  assert.equal(isAllowedHost('localhost:47390', 47390), true)
  assert.equal(isAllowedHost('evil.example:47390', 47390), false)
  assert.equal(isAllowedHost('127.0.0.1:1', 47390), false)
  assert.equal(isAllowedHost(undefined, 47390), false)
})

test('a session without a tombstone is live, then inactive after 6 hours', () => {
  const fresh = record('fresh')
  const quiet = record('quiet', { updatedAt: NOW - INACTIVE_AFTER_MS - 1 })
  const done = record('done', { ended: true })
  const states = Object.fromEntries(filterSessions([fresh, quiet, done], NOW).show.map(r => [r.sessionId, r.state]))
  assert.deepEqual(states, { fresh: 'live', quiet: 'inactive', done: 'ended' })
})

test('anything older than a day is hidden and an ended session older than a week deleted, by updatedAt', () => {
  const old = record('old', { updatedAt: NOW - HIDE_AFTER_MS - 1 })
  const oldEnded = record('oldEnded', { ended: true, updatedAt: NOW - HIDE_AFTER_MS - 1 })
  const ancient = record('ancient', { ended: true, updatedAt: NOW - DELETE_AFTER_MS - 1 })
  const idle = record('idle', { updatedAt: NOW - DELETE_AFTER_MS - 1 })
  const quietMonth = record('quietMonth', { updatedAt: NOW - ABANDON_AFTER_MS })
  const abandoned = record('abandoned', { updatedAt: NOW - ABANDON_AFTER_MS - 1 })
  const { show, remove } = filterSessions([record('now'), old, oldEnded, ancient, idle, quietMonth, abandoned], NOW)
  assert.deepEqual(show.map(r => r.sessionId), ['now'])
  assert.deepEqual(remove.map(r => r.sessionId), ['ancient', 'abandoned'])
})

test('readSessions skips junk, wrong versions and oversize files, and deletes week-old ended files with their inbox and ack', () => {
  const scratch = temp('todo-read-')
  fs.writeFileSync(path.join(scratch, 'ok.json'), JSON.stringify(record('ok')))
  fs.writeFileSync(path.join(scratch, 'bad.json'), '{not json')
  fs.writeFileSync(path.join(scratch, 'v2.json'), JSON.stringify(record('v3', { v: 3 })))
  fs.writeFileSync(path.join(scratch, 'big.json'), JSON.stringify(record('big', { pad: 'x'.repeat(600 * 1024) })))
  fs.writeFileSync(path.join(scratch, 'old.json'), JSON.stringify(record('old', { ended: true, updatedAt: NOW - DELETE_AFTER_MS - 1 })))
  fs.writeFileSync(path.join(scratch, 'old.inbox.jsonl'), '{}\n')
  fs.writeFileSync(path.join(scratch, 'old.ack.json'), JSON.stringify({ seq: 1, results: [] }))
  fs.writeFileSync(path.join(scratch, 'idle.json'), JSON.stringify(record('idle', { updatedAt: NOW - DELETE_AFTER_MS - 1 })))
  fs.writeFileSync(path.join(scratch, 'idle.inbox.jsonl'), '{}\n')
  fs.writeFileSync(path.join(scratch, 'crashed.json'), JSON.stringify(record('crashed', { updatedAt: NOW - ABANDON_AFTER_MS - 1 })))
  fs.writeFileSync(path.join(scratch, 'crashed.inbox.jsonl'), '{}\n')
  fs.writeFileSync(path.join(scratch, 'crashed.ack.json'), JSON.stringify({ seq: 1, results: [] }))
  fs.writeFileSync(path.join(scratch, 'note.txt'), 'ignore me')
  assert.deepEqual(readSessions(scratch, NOW).map(r => r.sessionId), ['ok'])
  for (const name of ['old.json', 'old.inbox.jsonl', 'old.ack.json', 'crashed.json', 'crashed.inbox.jsonl', 'crashed.ack.json']) {
    assert.equal(fs.existsSync(path.join(scratch, name)), false, name)
  }
  for (const name of ['idle.json', 'idle.inbox.jsonl']) assert.equal(fs.existsSync(path.join(scratch, name)), true, name)
  assert.equal(fs.existsSync(path.join(scratch, 'big.json')), true)
  fs.rmSync(scratch, { recursive: true, force: true })
})

test('sanitizeSnapshot repairs a bad accent and drops bad nodes instead of the record', () => {
  const clean = sanitizeSnapshot(
    record('s', {
      accent: 'red;x',
      plan: {
        title: 'P',
        nodes: [
          { id: '1', parentId: null, title: 'ok', status: 'pending' },
          { id: '2', parentId: null, title: 'bad status', status: 'weird' },
          { id: '3', parentId: null, title: 7, status: 'pending' },
        ],
      },
      activity: { phase: 'tool', subagents: ['a', 3] },
    }),
  )
  assert.equal(clean.accent, '#d97757')
  assert.deepEqual(clean.plan.nodes.map(n => n.id), ['1'])
  assert.deepEqual(clean.activity.subagents, ['a'])
  assert.equal(sanitizeSnapshot(record('../x')), null)
})

test('a request with a foreign Host header is refused with 403', async () => {
  assert.equal((await request(running.port, '/api/sessions', { host: 'evil.example', cookie: COOKIE })).status, 403)
  assert.equal((await request(running.port, '/', { host: `evil.example:${running.port}` })).status, 403)
})

test('the login flow: no cookie is 401, a one-time ?c= sets a random session cookie and redirects, anything else does not', async () => {
  assert.equal((await request(running.port, '/api/sessions')).status, 401)
  assert.equal((await request(running.port, '/api/sessions', { cookie: `tlv_${running.port}=wrong` })).status, 401)
  assert.equal((await request(running.port, '/api/sessions', { cookie: `tlv=${MASTER}` })).status, 401)
  assert.equal((await request(running.port, '/api/sessions', { cookie: `tlv_${running.port}=${MASTER}` })).status, 401)
  const events = await listen(running.port, `tlv_${running.port}=wrong`)
  assert.equal(events.status, 401)
  events.stop()
  const code = await codeOf(running.port)
  assert.match(code, /^[A-Za-z0-9_-]{32}$/)
  const login = await request(running.port, `/?c=${code}`)
  assert.equal(login.status, 302)
  assert.equal(login.headers.location, '/')
  const cookie = login.headers['set-cookie'][0]
  assert.match(cookie, new RegExp(`^tlv_${running.port}=[A-Za-z0-9_-]{32,}; HttpOnly; SameSite=Strict; Path=/$`))
  assert.ok(!cookie.includes(MASTER) && !cookie.includes(code), 'the cookie is neither the master nor the code')
  assert.equal((await request(running.port, '/', { cookie: cookie.split(';')[0] })).status, 200)
  const wrong = await request(running.port, '/?c=nope')
  assert.equal(wrong.status, 401)
  assert.equal(wrong.headers['set-cookie'], undefined)
  assert.match(wrong.body, /Open the viewer with \/todo web or the Open button in the Plan pane/)
  // The old ?t= login and the master as a code are not accepted.
  assert.equal((await request(running.port, `/?t=${MASTER}`)).status, 401)
  assert.equal((await request(running.port, `/?c=${MASTER}`)).status, 401)
  assert.deepEqual(JSON.parse((await request(running.port, '/api/sessions', { cookie: COOKIE })).body).map(r => r.sessionId), ['a'])
})

test('a login code works once; the same URL fails the second time', async () => {
  const code = await codeOf(running.port)
  assert.equal((await request(running.port, `/?c=${code}`)).status, 302)
  const again = await request(running.port, `/?c=${code}`)
  assert.equal(again.status, 401)
  assert.equal(again.headers['set-cookie'], undefined)
})

test('a login code expires after its lifetime', async () => {
  const folder = temp('todo-code-ttl-')
  const sessions = path.join(folder, 'sessions')
  fs.mkdirSync(sessions)
  let clock = NOW
  const server = await startServer({ dir: sessions, port: 0, master: MASTER, csrf: CSRF, now: () => clock })
  const fresh = JSON.parse((await request(server.port, '/api/login-code', { method: 'POST', headers: masterHeader })).body).code
  const stale = JSON.parse((await request(server.port, '/api/login-code', { method: 'POST', headers: masterHeader })).body).code
  clock = NOW + CODE_TTL_MS - 1000
  assert.equal((await request(server.port, `/?c=${fresh}`)).status, 302)
  clock = NOW + CODE_TTL_MS + 1000
  assert.equal((await request(server.port, `/?c=${stale}`)).status, 401)
  await server.close()
  fs.rmSync(folder, { recursive: true, force: true })
})

test('POST /api/login-code needs the master header, no Origin and a loopback caller', async () => {
  const port = running.port
  assert.equal((await request(port, '/api/login-code', { method: 'POST' })).status, 403)
  assert.equal((await request(port, '/api/login-code', { method: 'POST', headers: { 'X-TLV-Master': 'wrong' } })).status, 403)
  assert.equal((await request(port, '/api/login-code', { method: 'POST', cookie: COOKIE })).status, 403)
  assert.equal((await request(port, '/api/login-code', { method: 'POST', headers: { ...masterHeader, Origin: `http://127.0.0.1:${port}` } })).status, 403)
  assert.equal((await request(port, '/api/login-code', { method: 'POST', headers: { ...masterHeader, Origin: 'http://evil.example' } })).status, 403)
  assert.equal((await request(port, '/api/login-code', { method: 'POST', host: 'evil.example', headers: masterHeader })).status, 403)
  assert.equal((await request(port, '/api/login-code', { method: 'GET', headers: masterHeader })).status, 404)
  assert.equal((await request(port, '/api/login-code', { method: 'POST', headers: masterHeader })).status, 200)
})

test('health needs no cookie and names the folder, version and process', async () => {
  const health = await request(running.port, '/health')
  assert.equal(health.status, 200)
  assert.deepEqual(JSON.parse(health.body), { ok: true, app: 'todo-list-viewer', version: VERSION, protocol: PROTOCOL, dirHash: dirHashOf(dir), pid: process.pid })
  const style = await request(running.port, '/style.css')
  assert.equal(style.status, 200)
  assert.match(style.headers['content-security-policy'], /base-uri 'none'; form-action 'none'/)
  assert.equal(style.headers['x-content-type-options'], 'nosniff')
  assert.equal(style.headers['cache-control'], 'no-store')
})

test('only the whitelisted files are served, whatever the path says', async () => {
  for (const bad of ['/../hooks/register.tsx', '/viewer.json', '/%2e%2e/viewer.json', '/server.mjs', '/index.html', '/hooks/register.tsx', '//etc/passwd']) {
    assert.equal((await request(running.port, bad, { cookie: COOKIE })).status, 404, bad)
  }
  assert.equal((await request(running.port, '/layout.mjs')).status, 200)
  assert.equal((await request(running.port, '/keys.mjs')).status, 200)
})

test('methods other than GET and HEAD are refused', async () => {
  assert.equal((await request(running.port, '/api/sessions', { method: 'POST', cookie: COOKIE })).status, 405)
})

test('the event stream sends the list on connect and again when a file changes', async () => {
  const events = await listen(running.port)
  await sleep(200)
  fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify(record('b')))
  await until(() => events.text().includes('"sessionId":"b"'))
  events.stop()
  assert.match(events.text(), /event: sessions/)
  assert.ok(events.text().includes('"sessionId":"a"'))
  assert.ok(events.text().includes('"sessionId":"b"'))
  fs.rmSync(path.join(dir, 'b.json'))
})

test('a client that joins while a change is pending does not suppress the broadcast to the others', async () => {
  const early = await listen(running.port)
  await sleep(100)
  fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify(record('c')))
  const late = await listen(running.port)
  await until(() => early.text().includes('"sessionId":"c"'))
  early.stop()
  late.stop()
  assert.ok(early.text().includes('"sessionId":"c"'))
  fs.rmSync(path.join(dir, 'c.json'))
})

// ---- ensure: each case starts its own folder and defaultPort 0, so a viewer on 47390 is untouched.

const startFor = async folder => {
  const sessions = path.join(folder, 'sessions')
  fs.mkdirSync(sessions, { recursive: true })

  return { sessions, server: await startServer({ dir: sessions, port: 0, master: MASTER }) }
}
const stopSpawned = sessions => {
  const info = readInfo(sessions)
  if (info !== null && info.pid !== process.pid) {
    try {
      process.kill(info.pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
  }
}

test('ensure reuses a running server for the same folder and version', async () => {
  const folder = temp('todo-ensure-a-')
  const { sessions, server } = await startFor(folder)
  writeInfo(sessions, { port: server.port, pid: process.pid, version: VERSION, master: MASTER, dirHash: dirHashOf(sessions) })
  const found = await ensure(sessions, { defaultPort: 0 })
  assert.equal(found.port, server.port)
  assert.equal(readInfo(sessions).pid, process.pid)
  const url = urlOf(found.port, found.code)
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?c=[A-Za-z0-9_-]{20,128}$/)
  assert.ok(!url.includes(MASTER))
  assert.equal((await request(server.port, `/?c=${found.code}`)).status, 302)
  assert.equal((await request(server.port, `/?c=${found.code}`)).status, 401)
  await server.close()
  fs.rmSync(folder, { recursive: true, force: true })
})

test('ensure does not reuse a viewer for another folder; it starts its own on another port', async () => {
  const other = temp('todo-ensure-other-')
  const mine = temp('todo-ensure-mine-')
  const { sessions: otherSessions, server } = await startFor(other)
  const mineSessions = path.join(mine, 'sessions')
  fs.mkdirSync(mineSessions, { recursive: true })
  // viewer.json names the other folder's server, as when the default port is held by another viewer.
  writeInfo(mineSessions, { port: server.port, pid: process.pid, version: VERSION, master: MASTER, dirHash: dirHashOf(otherSessions) })
  const found = await ensure(mineSessions, { defaultPort: server.port })
  try {
    assert.notEqual(found, null)
    assert.notEqual(found.port, server.port)
    const info = readInfo(mineSessions)
    assert.equal(info.port, found.port)
    assert.equal(info.dirHash, dirHashOf(mineSessions))
    assert.notEqual(info.pid, process.pid)
    assert.equal(fs.statSync(path.join(mine, 'viewer.json')).mode & 0o777, 0o600)
  } finally {
    stopSpawned(mineSessions)
    await server.close()
    fs.rmSync(other, { recursive: true, force: true })
    await sleep(300)
    fs.rmSync(mine, { recursive: true, force: true })
  }
})

test('ensure replaces a stale viewer.json that points at a dead port', async () => {
  const folder = temp('todo-ensure-dead-')
  const sessions = path.join(folder, 'sessions')
  fs.mkdirSync(sessions, { recursive: true })
  const probe = await startServer({ dir: sessions, port: 0 })
  const deadPort = probe.port
  await probe.close()
  writeInfo(sessions, { port: deadPort, pid: 999999, version: VERSION, master: 'old-master-old-master-old-master', dirHash: dirHashOf(sessions) })
  const found = await ensure(sessions, { defaultPort: 0 })
  try {
    assert.notEqual(found, null)
    assert.match(found.code, /^[A-Za-z0-9_-]{32}$/)
    assert.equal((await request(found.port, '/health')).status, 200)
  } finally {
    stopSpawned(sessions)
    await sleep(300)
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

// ---- builder edits: POST /api/sessions/<id>/ops

const record2 = (id, extra = {}) =>
  record(id, {
    v: 2,
    approvalRequired: true,
    idle: true,
    canEdit: true,
    plan: {
      title: 'Plan',
      rev: 3,
      approval: { state: 'draft', approvedRev: 0, approvedAt: 0 },
      nodes: [
        { id: '1', parentId: null, title: 'One', status: 'pending', detail: 'x'.repeat(3000), doneWhen: 'y'.repeat(900), owner: 'user', order: 0, editedBy: 'claude' },
        { id: '2', parentId: null, title: 'Two', status: 'pending', owner: 'wrong' },
      ],
    },
    ...extra,
  })
const OPS = [{ op: 'update', id: '1', patch: { title: 'Renamed' } }]
const post = (port, id, { body = { baseRev: 3, ops: OPS }, cookie = COOKIE, origin = `http://127.0.0.1:${port}`, csrf = CSRF, type = 'application/json', method = 'POST' } = {}) => {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const headers = { 'Content-Type': type, 'Content-Length': Buffer.byteLength(text) }
  if (origin !== null) headers.Origin = origin
  if (csrf !== null) headers['X-TLV-CSRF'] = csrf

  return request(port, `/api/sessions/${id}/ops`, { method, cookie, headers, body: text })
}
const inboxPath = id => path.join(dir, `${id}.inbox.jsonl`)
const inboxLines = id => (fs.existsSync(inboxPath(id)) ? fs.readFileSync(inboxPath(id), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])

test('a v2 snapshot keeps the builder fields, clipped and defaulted; v1 stays read-only', () => {
  const clean = sanitizeSnapshot(record2('s'))
  assert.equal(clean.v, 2)
  assert.equal(clean.plan.rev, 3)
  assert.deepEqual(clean.plan.approval, { state: 'draft', approvedRev: 0, approvedAt: 0 })
  assert.equal(clean.plan.nodes[0].detail.length, 2000)
  assert.equal(clean.plan.nodes[0].doneWhen.length, 400)
  assert.equal(clean.plan.nodes[0].owner, 'user')
  assert.equal(clean.plan.nodes[1].owner, 'claude')
  assert.equal(clean.canEdit, true)
  assert.equal(sanitizeSnapshot(record2('s', { ended: true })).canEdit, false)
  assert.equal(sanitizeSnapshot(record2('s', { canEdit: false })).canEdit, false)
  const v1 = sanitizeSnapshot(record('old'))
  assert.equal(v1.canEdit, false)
  assert.equal(v1.plan.rev, undefined)
})

test('GET /api/csrf needs the cookie and returns the per-server token, not the master', async () => {
  assert.equal((await request(running.port, '/api/csrf')).status, 401)
  const got = await request(running.port, '/api/csrf', { cookie: COOKIE })
  assert.equal(got.status, 200)
  assert.deepEqual(JSON.parse(got.body), { token: CSRF })
  assert.notEqual(CSRF, MASTER)
})

test('POST ops is refused without the cookie (401), with a wrong or missing Origin or CSRF (403)', async () => {
  fs.writeFileSync(path.join(dir, 'e1.json'), JSON.stringify(record2('e1')))
  assert.equal((await post(running.port, 'e1', { cookie: null })).status, 401)
  assert.equal((await post(running.port, 'e1', { cookie: `tlv_${running.port}=wrong` })).status, 401)
  assert.equal((await post(running.port, 'e1', { origin: 'http://evil.example' })).status, 403)
  assert.equal((await post(running.port, 'e1', { origin: `http://localhost:${running.port}` })).status, 403)
  assert.equal((await post(running.port, 'e1', { origin: null })).status, 403)
  assert.equal((await post(running.port, 'e1', { csrf: 'nope' })).status, 403)
  assert.equal((await post(running.port, 'e1', { csrf: MASTER })).status, 403)
  assert.equal((await post(running.port, 'e1', { csrf: null })).status, 403)
  assert.deepEqual(inboxLines('e1'), [])
})

test('POST ops answers 413 and stops reading a chunked body that grows past the cap', async () => {
  fs.writeFileSync(path.join(dir, 'e2c.json'), JSON.stringify(record2('e2c')))
  const piece = Buffer.alloc(64 * 1024, 'x')
  const total = 400
  const outcome = await new Promise(resolve => {
    let status = 0
    let sent = 0
    const req = http.request(
      {
        host: '127.0.0.1',
        port: running.port,
        path: '/api/sessions/e2c/ops',
        method: 'POST',
        headers: { Host: `127.0.0.1:${running.port}`, Cookie: COOKIE, Origin: `http://127.0.0.1:${running.port}`, 'X-TLV-CSRF': CSRF, 'Content-Type': 'application/json' },
      },
      res => {
        status = res.statusCode
        res.resume()
      },
    )
    req.on('error', () => {})
    req.on('close', () => resolve({ status, sent }))
    const next = () => {
      if (sent >= total || req.destroyed) return req.destroyed ? undefined : req.end()
      sent += 1
      if (req.write(piece)) setImmediate(next)
      else req.once('drain', next)
    }
    next()
  })
  assert.equal(outcome.status, 413)
  assert.ok(outcome.sent < total, `client wrote all ${outcome.sent} chunks`)
})

test('POST ops checks content type (415), size (413), session (400/404/409) and op shape (400)', async () => {
  fs.writeFileSync(path.join(dir, 'e2.json'), JSON.stringify(record2('e2')))
  fs.writeFileSync(path.join(dir, 'e2end.json'), JSON.stringify(record2('e2end', { ended: true })))
  fs.writeFileSync(path.join(dir, 'e2v1.json'), JSON.stringify(record('e2v1')))
  const port = running.port
  assert.equal((await post(port, 'e2', { type: 'text/plain' })).status, 415)
  assert.equal((await post(port, 'e2', { type: 'application/x-www-form-urlencoded' })).status, 415)
  const big = await post(port, 'e2', { body: { baseRev: 3, ops: [{ op: 'message', text: 'a' }], pad: 'x'.repeat(70 * 1024) } })
  assert.equal(big.status, 413)
  assert.equal((await post(port, 'nope')).status, 404)
  assert.equal((await post(port, 'e2end')).status, 409)
  assert.equal((await post(port, 'e2v1')).status, 409)
  assert.equal((await post(port, 'bad%20id')).status, 400)
  assert.equal((await post(port, 'e2', { body: '{not json' })).status, 400)
  for (const body of [
    { ops: OPS },
    { baseRev: 'x', ops: OPS },
    { baseRev: 3, ops: [] },
    { baseRev: 3, ops: 'x' },
    { baseRev: 3, ops: Array.from({ length: 51 }, () => OPS[0]) },
    { baseRev: 3, ops: [{ op: 'explode' }] },
    { baseRev: 3, ops: ['update'] },
    { baseRev: 3, ops: [{ op: 'move', id: '1', parent: null }] },
    { baseRev: 3, ops: [{ op: 'add', parent: null, node: {} }] },
    { baseRev: 3, ops: [{ op: 'message', text: 'x'.repeat(2001) }] },
  ]) {
    const result = await post(port, 'e2', { body })
    assert.equal(result.status, 400, JSON.stringify(body).slice(0, 60))
    assert.equal(typeof JSON.parse(result.body).error, 'string')
  }
  assert.deepEqual(inboxLines('e2'), [])
})

test('an accepted POST answers 202 with seq 1 then 2 and appends one line each, mode 0600', async () => {
  fs.writeFileSync(path.join(dir, 'e3.json'), JSON.stringify(record2('e3')))
  const first = await post(running.port, 'e3')
  assert.equal(first.status, 202)
  assert.deepEqual(JSON.parse(first.body), { seq: 1 })
  const second = await post(running.port, 'e3', { body: { baseRev: 4, ops: [{ op: 'approve', rev: 4 }] } })
  assert.deepEqual(JSON.parse(second.body), { seq: 2 })
  const lines = inboxLines('e3')
  assert.deepEqual(lines.map(l => [l.seq, l.baseRev]), [[1, 3], [2, 4]])
  assert.deepEqual(lines[0].ops, OPS)
  assert.equal(typeof lines[0].at, 'number')
  assert.equal(fs.statSync(inboxPath('e3')).mode & 0o777, 0o600)
  // Another session has its own count.
  fs.writeFileSync(path.join(dir, 'e3b.json'), JSON.stringify(record2('e3b')))
  assert.deepEqual(JSON.parse((await post(running.port, 'e3b')).body), { seq: 1 })
})

test('the seq continues from the ack after the inbox was compacted, and a restart does not reuse a seq', async () => {
  const folder = temp('todo-seq-')
  const sessions = path.join(folder, 'sessions')
  fs.mkdirSync(sessions)
  fs.writeFileSync(path.join(sessions, 'q.json'), JSON.stringify(record2('q')))
  fs.writeFileSync(path.join(sessions, 'q.ack.json'), JSON.stringify({ seq: 7, results: [{ seq: 7, ok: true }] }))
  const first = await startServer({ dir: sessions, port: 0, master: MASTER, csrf: CSRF })
  assert.deepEqual(JSON.parse((await post(first.port, 'q', { cookie: await loginCookie(first.port) })).body), { seq: 8 })
  await first.close()
  const second = await startServer({ dir: sessions, port: 0, master: MASTER, csrf: CSRF })
  assert.deepEqual(JSON.parse((await post(second.port, 'q', { cookie: await loginCookie(second.port) })).body), { seq: 9 })
  await second.close()
  fs.rmSync(folder, { recursive: true, force: true })
})

test('a forged huge seq in the inbox does not push the next seq out of the range the mod applies', async () => {
  fs.writeFileSync(path.join(dir, 'e9.json'), JSON.stringify(record2('e9')))
  fs.writeFileSync(path.join(dir, 'e9.ack.json'), JSON.stringify({ seq: 4, results: [{ seq: 4, ok: true }] }))
  fs.writeFileSync(inboxPath('e9'), `${JSON.stringify({ seq: 1e300, at: NOW, baseRev: 3, ops: OPS })}\n`, { mode: 0o600 })
  assert.deepEqual(JSON.parse((await post(running.port, 'e9')).body), { seq: 5 })
  assert.deepEqual(JSON.parse((await post(running.port, 'e9')).body), { seq: 6 })
})

test('when the ack advances the acked lines leave the inbox, the rest stay, and the page gets the results', async () => {
  fs.writeFileSync(path.join(dir, 'e4.json'), JSON.stringify(record2('e4')))
  for (let i = 0; i < 3; i += 1) await post(running.port, 'e4')
  assert.equal(inboxLines('e4').length, 3)
  fs.writeFileSync(path.join(dir, 'e4.ack.json'), JSON.stringify({ seq: 2, results: [{ seq: 1, ok: true }, { seq: 2, ok: false, error: 'Unknown step 9' }] }))
  await until(() => inboxLines('e4').length === 1)
  assert.deepEqual(inboxLines('e4').map(l => l.seq), [3])
  assert.equal(fs.statSync(inboxPath('e4')).mode & 0o777, 0o600)
  assert.equal(compactInbox(dir, 'e4'), false)
  assert.deepEqual(readAck(dir, 'e4').results.map(r => r.ok), [true, false])
  const listed = JSON.parse((await request(running.port, '/api/sessions', { cookie: COOKIE })).body).find(r => r.sessionId === 'e4')
  assert.deepEqual(listed.lastAck, { seq: 2, ok: false, error: 'Unknown step 9' })
  assert.deepEqual(listed.acks.map(r => r.seq), [1, 2])
  // The ack file is not mistaken for a plan.
  assert.equal(JSON.parse((await request(running.port, '/api/sessions', { cookie: COOKIE })).body).filter(r => r.sessionId === 'e4').length, 1)
  fs.writeFileSync(path.join(dir, 'e4.ack.json'), JSON.stringify({ seq: 3, results: [{ seq: 3, ok: true }] }))
  await until(() => inboxLines('e4').length === 0)
  assert.deepEqual(inboxLines('e4'), [])
  assert.equal(JSON.parse((await post(running.port, 'e4')).body).seq, 4)
})

test('OPTIONS is 405 with no CORS headers, on the ops route and everywhere else', async () => {
  fs.writeFileSync(path.join(dir, 'e5.json'), JSON.stringify(record2('e5')))
  for (const target of ['/api/sessions/e5/ops', '/api/sessions', '/api/csrf']) {
    const result = await request(running.port, target, { method: 'OPTIONS', cookie: COOKIE, headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' } })
    assert.equal(result.status, 405, target)
    assert.equal(Object.keys(result.headers).filter(name => name.startsWith('access-control-')).length, 0)
  }
  assert.equal((await request(running.port, '/api/csrf', { method: 'POST', cookie: COOKIE })).status, 405)
})

test('a session with canEdit false is refused with 409 and nothing is queued', async () => {
  fs.writeFileSync(path.join(dir, 'ro.json'), JSON.stringify(record2('ro', { canEdit: false })))
  const result = await post(running.port, 'ro')
  assert.equal(result.status, 409)
  assert.deepEqual(inboxLines('ro'), [])
})

test('the inbox is capped: 429 at 500 lines and at 1 MB, and edits resume once it shrinks', async () => {
  fs.writeFileSync(path.join(dir, 'cap.json'), JSON.stringify(record2('cap')))
  const line = `${JSON.stringify({ seq: 1, at: NOW, baseRev: 3, ops: OPS })}\n`
  fs.writeFileSync(inboxPath('cap'), line.repeat(MAX_INBOX_LINES - 1), { mode: 0o600 })
  assert.equal((await post(running.port, 'cap')).status, 202)
  const full = await post(running.port, 'cap')
  assert.equal(full.status, 429)
  assert.equal(typeof JSON.parse(full.body).error, 'string')
  assert.equal(inboxLines('cap').length, MAX_INBOX_LINES)
  fs.writeFileSync(path.join(dir, 'cap2.json'), JSON.stringify(record2('cap2')))
  fs.writeFileSync(inboxPath('cap2'), `${JSON.stringify({ seq: 1, at: NOW, baseRev: 3, ops: [{ op: 'message', text: 'x' }], pad: 'p'.repeat(1024 * 1024) })}\n`, { mode: 0o600 })
  assert.equal((await post(running.port, 'cap2')).status, 429)
  fs.writeFileSync(inboxPath('cap'), '')
  assert.equal((await post(running.port, 'cap')).status, 202)
})

test('the snapshot keeps addedAfterApproval and an ack warning', () => {
  const clean = sanitizeSnapshot(record2('w', {
    plan: { title: 'P', rev: 1, approval: { state: 'approved', approvedRev: 1, approvedAt: 1 }, nodes: [{ id: '1', parentId: null, title: 'A', status: 'pending', addedAfterApproval: true }, { id: '2', parentId: null, title: 'B', status: 'pending', addedAfterApproval: 'yes' }] },
    lastAck: { seq: 4, ok: true, warning: 'sent as a note' },
  }))
  assert.equal(clean.plan.nodes[0].addedAfterApproval, true)
  assert.equal(clean.plan.nodes[1].addedAfterApproval, undefined)
  assert.deepEqual(clean.lastAck, { seq: 4, ok: true, warning: 'sent as a note' })
})

// ---- session name

test('sanitizeSnapshot keeps a name, clips it to 120 characters and defaults to empty', () => {
  assert.equal(sanitizeSnapshot(record2('n1', { name: 'Fix the login bug' })).name, 'Fix the login bug')
  assert.equal(sanitizeSnapshot(record2('n2', { name: 'x'.repeat(500) })).name.length, 120)
  assert.equal(sanitizeSnapshot(record2('n3')).name, '')
  assert.equal(sanitizeSnapshot(record2('n4', { name: 7 })).name, '')
})

// ---- removing ended sessions: POST /api/sessions/<id>/remove and POST /api/clear-ended

const postTo = (port, urlPath, { cookie = COOKIE, origin = `http://127.0.0.1:${port}`, csrf = CSRF, method = 'POST', body = '' } = {}) => {
  const headers = { 'Content-Length': Buffer.byteLength(body) }
  if (origin !== null) headers.Origin = origin
  if (csrf !== null) headers['X-TLV-CSRF'] = csrf

  return request(port, urlPath, { method, cookie, headers, body })
}
const filesOf = id => [`${id}.json`, `${id}.inbox.jsonl`, `${id}.ack.json`].map(name => path.join(dir, name))
const writeSession = (id, extra = {}) => {
  const [snap, inbox, ack] = filesOf(id)
  fs.writeFileSync(snap, JSON.stringify(record2(id, extra)))
  fs.writeFileSync(inbox, '{"seq":1}\n')
  fs.writeFileSync(ack, '{"seq":1,"results":[]}')
}

test('POST /api/sessions/<id>/remove deletes an ended session and its inbox and ack files', async () => {
  writeSession('rm1', { ended: true, canEdit: false })
  const got = await postTo(running.port, '/api/sessions/rm1/remove')
  assert.equal(got.status, 200)
  assert.deepEqual(JSON.parse(got.body), { removed: 1 })
  for (const file of filesOf('rm1')) assert.equal(fs.existsSync(file), false, file)
})

test('remove refuses a live session with 409 and leaves its files', async () => {
  writeSession('rm2')
  const got = await postTo(running.port, '/api/sessions/rm2/remove')
  assert.equal(got.status, 409)
  assert.equal(JSON.parse(got.body).error, 'The session has not ended')
  for (const file of filesOf('rm2')) assert.equal(fs.existsSync(file), true, file)
})

test('remove checks the cookie (401), Origin and CSRF (403), the id (400) and the session (404)', async () => {
  writeSession('rm3', { ended: true, canEdit: false })
  assert.equal((await postTo(running.port, '/api/sessions/rm3/remove', { cookie: null })).status, 401)
  assert.equal((await postTo(running.port, '/api/sessions/rm3/remove', { origin: 'http://evil.example' })).status, 403)
  assert.equal((await postTo(running.port, '/api/sessions/rm3/remove', { origin: null })).status, 403)
  assert.equal((await postTo(running.port, '/api/sessions/rm3/remove', { csrf: 'nope' })).status, 403)
  assert.equal((await postTo(running.port, '/api/sessions/rm3/remove', { csrf: null })).status, 403)
  assert.equal((await postTo(running.port, '/api/sessions/nope/remove')).status, 404)
  assert.equal((await postTo(running.port, '/api/sessions/bad%20id/remove')).status, 400)
  assert.equal((await postTo(running.port, '/api/sessions/%E0%A4%A/remove')).status, 400)
  for (const file of filesOf('rm3')) assert.equal(fs.existsSync(file), true, file)
  fs.rmSync(filesOf('rm3')[0])
})

test('POST /api/clear-ended removes only the ended sessions and returns the count', async () => {
  const before = readSessions(dir, NOW).filter(item => item.ended).map(item => item.sessionId)
  for (const id of before) for (const file of filesOf(id)) fs.rmSync(file, { force: true })
  writeSession('ce1', { ended: true, canEdit: false })
  writeSession('ce2', { ended: true, canEdit: false })
  writeSession('ce3')
  assert.equal((await postTo(running.port, '/api/clear-ended', { cookie: null })).status, 401)
  assert.equal((await postTo(running.port, '/api/clear-ended', { origin: 'http://evil.example' })).status, 403)
  assert.equal((await postTo(running.port, '/api/clear-ended', { csrf: 'nope' })).status, 403)
  assert.equal(fs.existsSync(filesOf('ce1')[0]), true)
  const got = await postTo(running.port, '/api/clear-ended', { body: '{}' })
  assert.equal(got.status, 200)
  assert.deepEqual(JSON.parse(got.body), { removed: 2 })
  for (const id of ['ce1', 'ce2']) for (const file of filesOf(id)) assert.equal(fs.existsSync(file), false, file)
  for (const file of filesOf('ce3')) assert.equal(fs.existsSync(file), true, file)
  assert.deepEqual(JSON.parse((await postTo(running.port, '/api/clear-ended')).body), { removed: 0 })
})

test('a removal reaches an open page on the event stream', async () => {
  writeSession('rm4', { ended: true, canEdit: false })
  const stream = await listen(running.port)
  await until(() => stream.text().includes('"rm4"'))
  await postTo(running.port, '/api/sessions/rm4/remove')
  await sleep(400)
  const events = stream.text().split('event: sessions').filter(Boolean)
  stream.stop()
  assert.ok(events.length >= 2)
  assert.ok(!events.at(-1).includes('"rm4"'))
})

test('GET to the removal routes is 405', async () => {
  assert.equal((await request(running.port, '/api/sessions/rm1/remove', { cookie: COOKIE })).status, 405)
  assert.equal((await request(running.port, '/api/clear-ended', { cookie: COOKIE })).status, 405)
})

test('the sessions helper module is served', async () => {
  const got = await request(running.port, '/sessions.mjs', { cookie: COOKIE })
  assert.equal(got.status, 200)
  assert.match(got.body, /sessionColor/)
})

const chainRepo = () => {
  const repo = fs.realpathSync(temp('todo-viewer-repo-'))
  fs.mkdirSync(path.join(repo, '.git'))
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/demo-t01\n')
  fs.mkdirSync(path.join(repo, 'docs', 'demo'), { recursive: true })
  fs.writeFileSync(
    path.join(repo, 'docs', 'demo', 'TODO.md'),
    '# Demo\n\nultraplan: demo | branch: feat/demo | base: main\nStatus: ACTIVE\n\n## Todos\n\n### T01 One\n- status: in_progress (#5)\n- needs: none\n\n### T02 Two\n- status: todo\n- needs: T01\n',
  )

  return repo
}

test('GET /api/chains/<id>: 401 without cookie, 400 bad id, 404 unknown session, 405 for POST', async () => {
  assert.equal((await request(running.port, '/api/chains/a')).status, 401)
  assert.equal((await request(running.port, '/api/chains/bad%20id', { cookie: COOKIE })).status, 400)
  assert.equal((await request(running.port, '/api/chains/%E0%A4%A', { cookie: COOKIE })).status, 400)
  const missing = await request(running.port, '/api/chains/nope', { cookie: COOKIE })
  assert.equal(missing.status, 404)
  assert.deepEqual(JSON.parse(missing.body), { error: 'Unknown session' })
  const post = await request(running.port, '/api/chains/a', { method: 'POST', cookie: COOKIE })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET, HEAD')
})

test('GET /api/chains/<id> returns the chain of the session repo, and an empty answer without a repo', async () => {
  const repo = chainRepo()
  fs.writeFileSync(path.join(dir, 'chain1.json'), JSON.stringify(record('chain1', { cwd: repo })))
  fs.writeFileSync(path.join(dir, 'chain2.json'), JSON.stringify(record('chain2', { cwd: '/nonexistent/dir' })))
  const got = await request(running.port, '/api/chains/chain1', { cookie: COOKIE })
  assert.equal(got.status, 200)
  assert.match(got.headers['content-type'], /application\/json/)
  const body = JSON.parse(got.body)
  assert.equal(body.repo, repo)
  assert.equal(body.branch, 'feat/demo-t01')
  assert.equal(body.chains.length, 1)
  const [chain] = body.chains
  assert.equal(chain.slug, 'demo')
  assert.deepEqual(chain.current, ['T01'])
  assert.deepEqual(chain.ready, [])
  assert.equal(chain.sessionTodo, 'T01')
  assert.deepEqual(chain.todoSessions, { T01: ['chain1'] })
  assert.equal((await request(running.port, '/api/chains/chain1', { cookie: COOKIE, method: 'HEAD' })).status, 200)
  const empty = await request(running.port, '/api/chains/chain2', { cookie: COOKIE })
  assert.deepEqual(JSON.parse(empty.body), { repo: null, branch: null, chains: [] })
  fs.rmSync(repo, { recursive: true, force: true })
})

test('the locked page uses no inline style, links /locked.css, and the stylesheet needs no cookie', async () => {
  const locked = await request(running.port, '/')
  assert.equal(locked.status, 401)
  assert.ok(!/style\s*=/i.test(locked.body), 'no style attribute')
  assert.match(locked.body, /<link rel="stylesheet" href="\/locked\.css">/)
  assert.equal(locked.headers['content-security-policy'], SECURITY_HEADERS['Content-Security-Policy'])
  const css = await request(running.port, '/locked.css')
  assert.equal(css.status, 200)
  assert.match(css.headers['content-type'], /^text\/css/)
  assert.match(css.body, /prefers-color-scheme|color-scheme/)
  assert.equal(css.headers['content-security-policy'], SECURITY_HEADERS['Content-Security-Policy'])
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /default-src 'self'; style-src 'self'; script-src 'self'/)
})

test('removeEndedSession keeps every file when the session was resumed before the final read', () => {
  writeSession('rc1', { ended: true, canEdit: false })
  // The reader the caller used saw ended:true; by the final read the mod has rewritten ended:false.
  const resumed = (d, id) => {
    fs.writeFileSync(filesOf(id)[0], JSON.stringify(record2(id)))

    return readEndedSnapshot(d, id)
  }
  assert.equal(removeEndedSession(dir, 'rc1', resumed), false)
  for (const file of filesOf('rc1')) assert.equal(fs.existsSync(file), true, file)
  fs.writeFileSync(filesOf('rc1')[0], JSON.stringify(record2('rc1', { ended: true, canEdit: false })))
  assert.equal(removeEndedSession(dir, 'rc1'), true)
  for (const file of filesOf('rc1')) assert.equal(fs.existsSync(file), false, file)
})

test('remove and clear-ended survive a resume between the check and the unlink', async () => {
  const seam = await startServer({
    dir,
    port: 0,
    master: MASTER,
    csrf: CSRF,
    // First read per id (the check) sees the ended snapshot; the second (the final read) comes after a resume.
    readSnapshot: (d, id) => {
      const seen = (seam.reads[id] ?? 0) + 1
      seam.reads[id] = seen
      if (seen === 2) fs.writeFileSync(filesOf(id)[0], JSON.stringify(record2(id)))

      return readEndedSnapshot(d, id)
    },
  })
  seam.reads = {}
  try {
    const cookie = await loginCookie(seam.port)
    writeSession('rc2', { ended: true, canEdit: false })
    const one = await postTo(seam.port, '/api/sessions/rc2/remove', { cookie })
    assert.equal(one.status, 409)
    for (const file of filesOf('rc2')) assert.equal(fs.existsSync(file), true, file)
    writeSession('rc3', { ended: true, canEdit: false })
    const all = await postTo(seam.port, '/api/clear-ended', { cookie })
    assert.equal(all.status, 200)
    assert.equal(JSON.parse(all.body).removed, 0)
    for (const file of filesOf('rc3')) assert.equal(fs.existsSync(file), true, file)
  } finally {
    await seam.close()
    for (const id of ['rc2', 'rc3']) for (const file of filesOf(id)) fs.rmSync(file, { force: true })
  }
})

test('removeAbandonedSession deletes a silent never-ended session but spares one that wrote since the check', () => {
  const stale = NOW - ABANDON_AFTER_MS - 1
  writeSession('ab1', { updatedAt: stale })
  // The caller saw a month of silence; by the final read the mod has written a fresh snapshot.
  const woke = (d, id) => {
    fs.writeFileSync(filesOf(id)[0], JSON.stringify(record2(id, { updatedAt: NOW })))

    return readEndedSnapshot(d, id)
  }
  assert.equal(removeAbandonedSession(dir, 'ab1', NOW, woke), false)
  for (const file of filesOf('ab1')) assert.equal(fs.existsSync(file), true, file)
  fs.writeFileSync(filesOf('ab1')[0], JSON.stringify(record2('ab1', { updatedAt: stale })))
  assert.equal(removeAbandonedSession(dir, 'ab1', NOW), true)
  for (const file of filesOf('ab1')) assert.equal(fs.existsSync(file), false, file)
})

// ---- focus: switch the newest open page to a session

const focus = (port, body, { headers = masterHeader, ...rest } = {}) =>
  request(port, '/api/focus', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body, ...rest })

test('POST /api/focus needs the master header, no Origin and a loopback caller', async () => {
  const { port } = running
  const body = JSON.stringify({ session: 'a' })
  assert.equal((await focus(port, body, { headers: {} })).status, 403)
  assert.equal((await focus(port, body, { headers: { 'X-TLV-Master': 'wrong' } })).status, 403)
  assert.equal((await focus(port, body, { headers: {}, cookie: COOKIE })).status, 403)
  assert.equal((await focus(port, body, { headers: { ...masterHeader, Origin: `http://127.0.0.1:${port}` } })).status, 403)
  assert.equal((await focus(port, body, { host: 'evil.example' })).status, 403)
  assert.equal((await request(port, '/api/focus', { method: 'GET', headers: masterHeader })).status, 404)
  assert.equal((await focus(port, body)).status, 200)
})

test('POST /api/focus refuses a body that is not {"session": <valid id>}', async () => {
  for (const bad of ['', 'not json', '[]', '{}', '{"session":5}', '{"session":""}', '{"session":"a/b"}', '{"session":"a b"}', `{"session":"${'x'.repeat(129)}"}`]) {
    assert.equal((await focus(running.port, bad)).status, 400, bad)
  }
  assert.equal((await focus(running.port, JSON.stringify({ session: 'x'.repeat(128) }))).status, 200)
})

// A page that confirms every focus event it gets, as app.js does.
const confirming = async (port, cookie = COOKIE, csrf = CSRF) => {
  const page = await listen(port, cookie)
  let acked = 0
  const timer = setInterval(async () => {
    const nonces = [...page.text().matchAll(/event: focus\ndata: (\{[^\n]*\})/g)].map(m => JSON.parse(m[1]).nonce)
    for (const nonce of nonces.slice(acked)) {
      acked += 1
      await postTo(port, '/api/focus-ack', { cookie, csrf, body: JSON.stringify({ nonce }) })
    }
  }, 20)

  return { ...page, stop: () => (clearInterval(timer), page.stop()) }
}

test('focus goes to the newest page and answers pages 1 once that page confirms it', async () => {
  const none = JSON.parse((await focus(running.port, '{"session":"a"}')).body)
  assert.deepEqual(none, { pages: 0 })
  const older = await confirming(running.port)
  await sleep(50)
  const newer = await confirming(running.port)
  await sleep(50)
  const answer = JSON.parse((await focus(running.port, '{"session":"sess-9_x"}')).body)
  assert.deepEqual(answer, { pages: 1 })
  older.stop()
  newer.stop()
  assert.match(newer.text(), /event: focus\ndata: \{"session":"sess-9_x","nonce":"[A-Za-z0-9_-]{16,64}"\}\n\n/)
  assert.ok(!older.text().includes('event: focus'))
})

test('a page that never confirms is skipped for the next newest, and with none confirming pages is 0', async () => {
  const live = await confirming(running.port)
  await sleep(50)
  const frozen = await listen(running.port)
  await sleep(50)
  const answer = JSON.parse((await focus(running.port, '{"session":"b"}')).body)
  assert.deepEqual(answer, { pages: 1 })
  assert.ok(frozen.text().includes('event: focus'))
  assert.ok(live.text().includes('event: focus'))
  live.stop()
  await sleep(50)
  assert.deepEqual(JSON.parse((await focus(running.port, '{"session":"c"}')).body), { pages: 0 })
  frozen.stop()
})

test('POST /api/focus-ack takes the write checks and refuses a bad or unknown nonce', async () => {
  const { port } = running
  const body = JSON.stringify({ nonce: 'a'.repeat(22) })
  assert.equal((await postTo(port, '/api/focus-ack', { cookie: '', body })).status, 401)
  assert.equal((await postTo(port, '/api/focus-ack', { origin: 'http://evil.example', body })).status, 403)
  assert.equal((await postTo(port, '/api/focus-ack', { csrf: 'wrong', body })).status, 403)
  assert.equal((await postTo(port, '/api/focus-ack', { body: '{"nonce":"short"}' })).status, 400)
  assert.equal((await postTo(port, '/api/focus-ack', { body })).status, 404)
  assert.equal((await request(port, '/api/focus-ack')).status, 405)
})

test('/icon.svg is served as an SVG without the login cookie, and the page and locked page link it', async () => {
  const icon = await request(running.port, '/icon.svg')
  assert.equal(icon.status, 200)
  assert.equal(icon.headers['content-type'], 'image/svg+xml')
  assert.match(icon.body, /^<svg /)
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /img-src 'self'/)
  const locked = await request(running.port, '/')
  assert.match(locked.body, /<link rel="icon" href="\/icon\.svg" type="image\/svg\+xml">/)
  assert.match(fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8'), /<link rel="icon" href="\/icon\.svg" type="image\/svg\+xml" \/>/)
})

test('ensure with a session to focus switches an open page and mints no code; with no page it returns a login code', async () => {
  const folder = temp('todo-ensure-focus-')
  const { sessions, server } = await startFor(folder)
  writeInfo(sessions, { port: server.port, pid: process.pid, version: VERSION, master: MASTER, dirHash: dirHashOf(sessions) })
  const lonely = await ensure(sessions, { defaultPort: 0, focus: 'sess-1' })
  assert.equal(lonely.port, server.port)
  assert.match(lonely.code, /^[A-Za-z0-9_-]{20,128}$/)
  assert.equal(lonely.focused, undefined)
  const cookie = await loginCookie(server.port)
  const page = await confirming(server.port, cookie, server.csrf)
  const found = await ensure(sessions, { defaultPort: 0, focus: 'sess-1' })
  assert.deepEqual(found, { port: server.port, focused: true })
  await until(() => page.text().includes('event: focus'))
  assert.ok(page.text().includes('"session":"sess-1"'))
  const plain = await ensure(sessions, { defaultPort: 0 })
  assert.match(plain.code, /^[A-Za-z0-9_-]{20,128}$/)
  page.stop()
  await server.close()
  fs.rmSync(folder, { recursive: true, force: true })
})

test('ensure --focus prints {"focused":true,"port":N} and no url when a page took it, and the old url output without --focus', async () => {
  const folder = temp('todo-ensure-cli-')
  const { sessions, server } = await startFor(folder)
  writeInfo(sessions, { port: server.port, pid: process.pid, version: VERSION, master: MASTER, dirHash: dirHashOf(sessions) })
  const script = fileURLToPath(new URL('./server.mjs', import.meta.url))
  const run = args => new Promise(resolve => execFile(process.execPath, [script, '--ensure', '--dir', sessions, ...args], { env: { ...process.env, TODO_LIST_VIEWER_PORT: '0' } }, (_e, stdout) => resolve(stdout)))
  const page = await confirming(server.port, await loginCookie(server.port), server.csrf)
  assert.deepEqual(JSON.parse(await run(['--focus', 'sess-2'])), { focused: true, port: server.port })
  assert.match(JSON.parse(await run([])).url, /^http:\/\/127\.0\.0\.1:\d+\/\?c=/)
  assert.deepEqual(Object.keys(JSON.parse(await run(['--focus', 'bad id']))), ['url'])
  page.stop()
  await server.close()
  fs.rmSync(folder, { recursive: true, force: true })
})

// ---- settings: GET and POST /api/settings write <config>/todo-list/settings.json beside the sessions folder

const postSettings = (port, { cookie = COOKIE, origin = `http://127.0.0.1:${port}`, csrf = CSRF, type = 'application/json', body = '' } = {}) => {
  const headers = { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) }
  if (origin !== null) headers.Origin = origin
  if (csrf !== null) headers['X-TLV-CSRF'] = csrf

  return request(port, '/api/settings', { method: 'POST', cookie, headers, body })
}

test('GET and POST /api/settings take the write checks, clamp values and write the file atomically with mode 0600', async () => {
  const folder = temp('todo-settings-srv-')
  const sessions = path.join(folder, 'sessions')
  fs.mkdirSync(sessions, { recursive: true })
  const settingsServer = await startServer({ dir: sessions, port: 0, master: MASTER, csrf: CSRF })
  const { port } = settingsServer
  try {
    const cookie = await loginCookie(port)
    const file = path.join(folder, 'settings.json')
    const body = JSON.stringify({ approval: false, approvalRule: { minSteps: 99, nested: false }, enforce: 'x', junk: 1 })
    assert.equal((await request(port, '/api/settings')).status, 401)
    assert.equal((await postSettings(port, { cookie: '', body })).status, 401)
    assert.equal((await postSettings(port, { cookie, origin: 'http://evil.example', body })).status, 403)
    assert.equal((await postSettings(port, { cookie, csrf: 'wrong', body })).status, 403)
    assert.equal((await postSettings(port, { cookie, csrf: null, body })).status, 403)
    assert.equal(fs.existsSync(file), false)
    assert.equal((await postSettings(port, { cookie, body: '{nope' })).status, 400)
    assert.equal((await postSettings(port, { cookie, body: '[1]' })).status, 400)
    assert.equal((await postSettings(port, { cookie, body: JSON.stringify({ pad: 'x'.repeat(5000) }) })).status, 413)
    assert.equal(fs.existsSync(file), false)
    const empty = JSON.parse((await request(port, '/api/settings', { cookie })).body)
    assert.deepEqual(empty.settings, {})
    assert.equal(empty.defaults.approvalRule.minSteps, 10)
    const saved = await postSettings(port, { cookie, body })
    assert.equal(saved.status, 200)
    const stored = { approval: false, approvalRule: { minSteps: 50, nested: false, parallel: false, userSteps: false } }
    assert.deepEqual(JSON.parse(saved.body).settings, stored)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 2, ...stored })
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(fs.readdirSync(folder).sort(), ['sessions', 'settings.json'])
    assert.deepEqual(JSON.parse((await request(port, '/api/settings', { cookie })).body).settings, stored)
    assert.equal((await postSettings(port, { cookie, type: 'text/plain', body })).status, 415)
  } finally {
    await settingsServer.close()
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

test('a v2 snapshot passes its four session settings on, and drops a malformed or extra-keyed set', () => {
  const settings = { approval: false, enforce: true, openBuilder: true, autoOpenPane: false }
  assert.deepEqual(sanitizeSnapshot(record2('s', { settings: { ...settings, extra: 'x' } })).settings, settings)
  assert.equal('settings' in sanitizeSnapshot(record2('s', { settings: { ...settings, approval: 'no' } })), false)
  assert.deepEqual(sanitizeSnapshot(record2('s', { settings: { ...settings, panelPosition: 'bottom' } })).settings, { ...settings, panelPosition: 'bottom' })
  assert.deepEqual(sanitizeSnapshot(record2('s', { settings: { ...settings, panelPosition: 'right' } })).settings, settings)
  assert.equal('settings' in sanitizeSnapshot(record2('s')), false)
  assert.equal('settings' in sanitizeSnapshot(record('s', { settings })), false)
})
