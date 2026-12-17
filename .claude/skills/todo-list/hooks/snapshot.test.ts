import { expect, test } from 'claude-code/testing'
import type { ActivityState, Plan } from '../types'
import { emptyActivity } from './activity'
import { accentHex, browserOpener, DEFAULT_ACCENT_HEX, MAX_NODES, MAX_TEXT, nameOf, snapshotDir, snapshotPath, toSnapshot, toTombstone, viewerAnswer, viewerUrl } from './snapshot'
import type { SnapshotInput } from './snapshot'

const plan: Plan = {
  title: 'Ship it',
  nodes: [
    { id: '1', parentId: null, title: 'Build', status: 'in_progress', activeForm: 'Building', source: 'plan', externalId: 'x', updatedAt: 9, parallel: true },
    { id: '1.1', parentId: '1', title: 'Compile', status: 'blocked', note: 'needs a key', source: 'plan', updatedAt: 9 },
  ],
  issued: [{ parent: '', last: 1 }], rev: 0, approval: { state: 'none', approvedRev: 0, approvedAt: 0 },
}
const activity: ActivityState = { ...emptyActivity(5), phase: 'tool', tool: 'Bash', subagents: ['a1'], running: [{ id: 't', tool: 'Bash' }] }
const input: SnapshotInput = { sessionId: 's-1', cwd: '/work/app/', name: 'Fix login', startedAt: 1, updatedAt: 2, accent: 'claude', plan, activity, approvalRequired: true, canEdit: true, settings: { approval: true, enforce: false, openBuilder: true, autoOpenPane: false, panelPosition: 'auto' } }
const NODE_1 = { id: '1', parentId: null, title: 'Build', activeForm: 'Building', status: 'in_progress', parallel: true, owner: 'claude', order: 1 }

test('snapshotDir prefers the config dir, falls back to HOME, and is undefined when both are empty', async () => {
  expect(snapshotDir('/cfg', '/home/me')).toBe('/cfg/todo-list/sessions')
  expect(snapshotDir('/cfg/', '/home/me')).toBe('/cfg/todo-list/sessions')
  expect(snapshotDir('  ', '/home/me/')).toBe('/home/me/.claude/todo-list/sessions')
  expect(snapshotDir('', '  ')).toBeUndefined()
})

test('snapshotPath rejects a session id that could leave the directory', async () => {
  expect(snapshotPath('/d', 'abc-123_X')).toBe('/d/abc-123_X.json')
  expect(snapshotPath('/d', '../x')).toBeUndefined()
  expect(snapshotPath('/d', 'a/b')).toBeUndefined()
  expect(snapshotPath('/d', '')).toBeUndefined()
  expect(snapshotPath('/d', 'a'.repeat(129))).toBeUndefined()
})

test('toSnapshot keeps the plan fields the viewer draws and drops internal ones', async () => {
  const snap = toSnapshot(input)
  expect(snap).toEqual({
    v: 2,
    sessionId: 's-1',
    cwd: '/work/app/',
    project: 'app',
    name: 'Fix login',
    startedAt: 1,
    updatedAt: 2,
    ended: false,
    accent: '#d97757',
    plan: {
      title: 'Ship it',
      rev: 0,
      approval: { state: 'none', approvedRev: 0, approvedAt: 0 },
      nodes: [NODE_1, { id: '1.1', parentId: '1', title: 'Compile', status: 'blocked', note: 'needs a key', owner: 'claude', order: 1 }],
    },
    approvalRequired: true,
    idle: false,
    canEdit: true,
    settings: { approval: true, enforce: false, openBuilder: true, autoOpenPane: false, panelPosition: 'auto' },
    activity: { phase: 'tool', tool: 'Bash', subagents: ['a1'] },
  })
  expect(JSON.stringify(snap)).not.toMatch(/externalId|issued|source|running|since/)
})

test('toSnapshot clips long text and caps the node count', async () => {
  const long = 'x'.repeat(MAX_TEXT + 50)
  const many: Plan = {
    title: long,
    nodes: Array.from({ length: MAX_NODES + 5 }, (_, i) => ({
      id: String(i + 1),
      parentId: null,
      title: long,
      status: 'pending' as const,
      note: long,
      source: 'plan' as const,
      updatedAt: 0,
    })),
    issued: [], rev: 0, approval: { state: 'none', approvedRev: 0, approvedAt: 0 },
  }
  const snap = toSnapshot({ ...input, plan: many })
  expect(snap.plan.title.length).toBe(MAX_TEXT)
  expect(snap.plan.nodes).toHaveLength(MAX_NODES)
  expect(snap.plan.nodes[0]?.title.length).toBe(MAX_TEXT)
  expect(snap.plan.nodes[0]?.note?.length).toBe(MAX_TEXT)
})

test('accentHex keeps a hex, maps a name, and falls back to the default', async () => {
  expect(accentHex('#C084FC')).toBe('#c084fc')
  expect(accentHex('green')).toBe('#30a46c')
  expect(accentHex('greenBright')).toBe('#30a46c')
  expect(accentHex('nonsense')).toBe(DEFAULT_ACCENT_HEX)
})

test('toTombstone is the same record marked ended', async () => {
  const live = toSnapshot(input)
  const gone = toTombstone(input)
  expect(live.ended).toBe(false)
  expect(gone.ended).toBe(true)
  expect(gone.canEdit).toBe(false)
  expect({ ...gone, ended: false, canEdit: true }).toEqual(live)
})

test('the session name passes into the snapshot and an ended record keeps it', async () => {
  expect(toSnapshot(input).name).toBe('Fix login')
  expect(toSnapshot({ ...input, name: '' }).name).toBe('')
  const gone = toTombstone(input)
  expect(gone.ended).toBe(true)
  expect(gone.name).toBe('Fix login')
})

test('nameOf flattens whitespace and clips to 120 characters', async () => {
  expect(nameOf('  a\n\tb  ')).toBe('a b')
  expect(nameOf('x'.repeat(300))).toHaveLength(120)
})

const TOKEN = 'abcdefghij0123456789_-ABCDEF'

test('viewerUrl accepts only the loopback address with a token from the last stdout line', async () => {
  const url = `http://127.0.0.1:47390/?c=${TOKEN}`
  expect(viewerUrl(`noise\n{"url":"${url}"}\n`)).toBe(url)
  expect(viewerUrl(`{"url":"http://evil.example/?c=${TOKEN}"}`)).toBeUndefined()
  expect(viewerUrl('{"url":"http://127.0.0.1:47390/"}')).toBeUndefined()
  expect(viewerUrl('{"url":"http://127.0.0.1:47390/?c=short"}')).toBeUndefined()
  expect(viewerUrl(`{"url":"${url}; touch x"}`)).toBeUndefined()
  expect(viewerUrl(`{"url":"http://127.0.0.1:47390/?t=${TOKEN}"}`)).toBeUndefined()
  expect(viewerUrl(`{"url":"http://localhost:47390/?c=${TOKEN}"}`)).toBeUndefined()
  expect(viewerUrl(`{"url":"https://127.0.0.1:47390/?c=${TOKEN}"}`)).toBeUndefined()
  expect(viewerUrl(`{"url":"http://127.0.0.1:47390/?c=${TOKEN}&x=1"}`)).toBeUndefined()
  expect(viewerUrl(`{"url":"http://127.0.0.1:47390/?c=${TOKEN}&x=1"}`)).toBeUndefined()
  expect(viewerUrl('not json')).toBeUndefined()
})

test('viewerAnswer reads a login url or a focused answer from the last stdout line and nothing else', async () => {
  const url = `http://127.0.0.1:47390/?c=${TOKEN}`
  expect(viewerAnswer(`{"url":"${url}"}`)).toEqual({ url })
  expect(viewerAnswer('noise\n{"focused":true,"port":47390}\n')).toEqual({ focused: true, port: 47390 })
  expect(viewerAnswer('{"focused":false,"port":47390}')).toBeUndefined()
  expect(viewerAnswer('{"focused":true}')).toBeUndefined()
  expect(viewerAnswer('{"focused":true,"port":"47390"}')).toBeUndefined()
  expect(viewerAnswer('{"focused":true,"port":70000}')).toBeUndefined()
  expect(viewerAnswer('{"url":"http://evil.example/?c=abc"}')).toBeUndefined()
  expect(viewerAnswer('not json')).toBeUndefined()
})

test('browserOpener picks open on macOS, xdg-open on Linux, and nothing elsewhere', async () => {
  expect(browserOpener('Darwin\n')).toBe('open')
  expect(browserOpener('Linux')).toBe('xdg-open')
  expect(browserOpener('MINGW64_NT')).toBeUndefined()
})

test('a step added after approval is marked in the snapshot, and an atom without approval still writes one', () => {
  const marked: Plan = { ...plan, nodes: plan.nodes.map(n => ({ ...n, addedAfterApproval: true })) }
  expect(toSnapshot({ ...input, plan: marked }).plan.nodes[0]?.addedAfterApproval).toBe(true)
  const { approval: _a, ...old } = plan
  expect(toSnapshot({ ...input, plan: old as Plan }).plan.approval).toEqual({ state: 'none', approvedRev: 0, approvedAt: 0 })
  expect(toSnapshot({ ...input, lastAck: { seq: 2, ok: true, warning: 'w' } }).lastAck).toEqual({ seq: 2, ok: true, warning: 'w' })
})
