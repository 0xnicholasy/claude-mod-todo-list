import type { ActivityPhase, ActivityState, Plan, PlanActor, PlanApproval, PlanOwner, PlanStatus } from '../types'
import { approvalOf } from './approval'
import { MAX_DETAIL, MAX_DONE_WHEN, orderOf } from './plan'
import { clean, cleanBlock } from './sanitize'
import type { PanelPosition } from './position'
import { DEFAULT_ACCENT } from './tree'

// The record each session writes for the web viewer. Versioned so the viewer can skip a shape it
// does not know; internal fields (source, externalId, issued, per-node updatedAt, running, since) stay out.
export const SNAPSHOT_VERSION = 2
export const MAX_TEXT = 300
export const MAX_NODES = 60
const MAX_SUBAGENTS = 20

export type SnapshotNode = {
  id: string
  parentId: string | null
  title: string
  activeForm?: string
  status: PlanStatus
  note?: string
  parallel?: boolean
  detail?: string
  doneWhen?: string
  owner: PlanOwner
  editedBy?: PlanActor
  order: number
  addedAfterApproval?: boolean
}

export type LastAck = { seq: number; ok: boolean; error?: string; warning?: string }

export type Snapshot = {
  v: 2
  sessionId: string
  cwd: string
  project: string
  // The session's title, '' when the host has not named it.
  name: string
  startedAt: number
  updatedAt: number
  ended: boolean
  accent: string
  plan: { title: string; rev: number; approval: PlanApproval; nodes: SnapshotNode[] }
  approvalRequired: boolean
  idle: boolean
  canEdit: boolean
  settings: SnapshotSettings
  lastAck?: LastAck
  activity: { phase: ActivityPhase; tool?: string; detail?: string; subagents: string[] }
}

// The settings this session acts on (plugin options overlaid by the viewer's settings file). The
// Settings page shows them for every key the file leaves unset, so it never shows a default the
// session does not use.
export type SnapshotSettings = { approval: boolean; enforce: boolean; openBuilder: boolean; autoOpenPane: boolean; panelPosition: PanelPosition }

export type SnapshotInput = {
  sessionId: string
  cwd: string
  name: string
  startedAt: number
  updatedAt: number
  accent: string
  plan: Plan
  activity: ActivityState
  // Whether the user's approval gates Claude right now; whether the viewer may send edits; the
  // result of the last batch applied from the inbox.
  approvalRequired: boolean
  canEdit: boolean
  settings: SnapshotSettings
  lastAck?: LastAck | null
}

// The hex the viewer draws for each accent name the status pane accepts; the viewer cannot use a
// terminal colour name.
const HEX_PATTERN = /^#[0-9a-fA-F]{6}$/
const NAMED_HEX: Record<string, string> = {
  claude: '#d97757',
  black: '#4b4b4b',
  red: '#e5484d',
  green: '#30a46c',
  yellow: '#e2b714',
  blue: '#3e63dd',
  magenta: '#c084fc',
  cyan: '#12a594',
  white: '#e6e6e6',
  gray: '#8b8d98',
  grey: '#8b8d98',
}
export const DEFAULT_ACCENT_HEX = NAMED_HEX[DEFAULT_ACCENT] ?? '#d97757'

// A #rrggbb value is kept; a name maps to its hex (a ...Bright name uses the base colour's hex);
// anything else is the default accent's hex.
export const accentHex = (accent: string): string => {
  if (HEX_PATTERN.test(accent)) return accent.toLowerCase()
  const name = accent.toLowerCase().replace(/bright$/, '')

  return NAMED_HEX[name] ?? DEFAULT_ACCENT_HEX
}

const stripSlash = (value: string): string => (value.length > 1 ? value.replace(/\/+$/, '') : value)

// `<CLAUDE_CONFIG_DIR>/todo-list/sessions`, else `<HOME>/.claude/todo-list/sessions`; undefined when both are empty.
export const snapshotDir = (config: string, home: string): string | undefined => {
  const base = stripSlash(config.trim())
  const fallback = stripSlash(home.trim())
  if (base !== '') return `${base}/todo-list/sessions`
  if (fallback !== '') return `${fallback}/.claude/todo-list/sessions`

  return undefined
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

// `<dir>/<sessionId>.json`; undefined when the id could escape the directory.
export const snapshotPath = (dir: string, sessionId: string): string | undefined =>
  SESSION_ID_PATTERN.test(sessionId) ? `${dir}/${sessionId}.json` : undefined

// `<dir>/<sessionId>.inbox.jsonl` (the viewer writes the user's edits there) and
// `<dir>/<sessionId>.ack.json` (the mod answers there); undefined when the id could escape the directory.
export const inboxPath = (dir: string, sessionId: string): string | undefined =>
  SESSION_ID_PATTERN.test(sessionId) ? `${dir}/${sessionId}.inbox.jsonl` : undefined
export const ackPath = (dir: string, sessionId: string): string | undefined =>
  SESSION_ID_PATTERN.test(sessionId) ? `${dir}/${sessionId}.ack.json` : undefined

const clip = (text: string): string => {
  const flat = clean(text)

  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat
}

// The last path segment of the working directory, whichever slash it uses.
export const MAX_NAME = 120

// A session title as stored and written: flattened and clipped to 120 characters.
export const nameOf = (title: string): string => clean(title).slice(0, MAX_NAME)

export const projectOf = (cwd: string): string => {
  const parts = cwd.split(/[\\/]/).filter(part => part !== '')

  return parts.at(-1) ?? cwd
}

const clipBlock = (text: string, max: number): string => {
  const flat = cleanBlock(text)

  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const nodeOf = (node: Plan['nodes'][number]): SnapshotNode => ({
  id: node.id,
  parentId: node.parentId,
  title: clip(node.title),
  ...(node.activeForm !== undefined ? { activeForm: clip(node.activeForm) } : {}),
  status: node.status,
  ...(node.note !== undefined ? { note: clip(node.note) } : {}),
  ...(node.parallel === true ? { parallel: true } : {}),
  ...(node.detail !== undefined ? { detail: clipBlock(node.detail, MAX_DETAIL) } : {}),
  ...(node.doneWhen !== undefined ? { doneWhen: clipBlock(node.doneWhen, MAX_DONE_WHEN) } : {}),
  owner: node.owner ?? 'claude',
  ...(node.editedBy !== undefined ? { editedBy: node.editedBy } : {}),
  order: orderOf(node),
  ...(node.addedAfterApproval === true ? { addedAfterApproval: true } : {}),
})

const activityOf = (activity: ActivityState): Snapshot['activity'] => ({
  phase: activity.phase,
  ...(activity.tool !== undefined ? { tool: clip(activity.tool) } : {}),
  ...(activity.detail !== undefined ? { detail: clip(activity.detail) } : {}),
  subagents: activity.subagents.slice(0, MAX_SUBAGENTS).map(clip),
})

export const toSnapshot = (input: SnapshotInput): Snapshot => ({
  v: SNAPSHOT_VERSION,
  sessionId: input.sessionId,
  cwd: input.cwd,
  project: projectOf(input.cwd),
  name: input.name,
  startedAt: input.startedAt,
  updatedAt: input.updatedAt,
  ended: false,
  accent: accentHex(input.accent),
  plan: {
    title: clip(input.plan.title),
    rev: input.plan.rev ?? 0,
    approval: approvalOf(input.plan),
    nodes: input.plan.nodes.slice(0, MAX_NODES).map(nodeOf),
  },
  approvalRequired: input.approvalRequired,
  idle: input.activity.phase === 'idle',
  canEdit: input.canEdit,
  settings: {
    approval: input.settings.approval,
    enforce: input.settings.enforce,
    openBuilder: input.settings.openBuilder,
    autoOpenPane: input.settings.autoOpenPane,
    panelPosition: input.settings.panelPosition,
  },
  ...(input.lastAck !== undefined && input.lastAck !== null
    ? { lastAck: { seq: input.lastAck.seq, ok: input.lastAck.ok, ...(input.lastAck.error !== undefined ? { error: clip(input.lastAck.error) } : {}), ...(input.lastAck.warning !== undefined ? { warning: clip(input.lastAck.warning) } : {}) } }
    : {}),
  activity: activityOf(input.activity),
})

// The same record marked ended; the viewer keeps showing it for a day.
export const toTombstone = (input: SnapshotInput): Snapshot => ({ ...toSnapshot(input), ended: true, canEdit: false })

// The viewer address from the one JSON line `server.mjs --ensure` prints: a loopback http address with
// a one-time login code. Nothing else is accepted, because the result is handed to `open`.
export const viewerUrl = (stdout: string): string | undefined => {
  const line = stdout.trim().split('\n').at(-1) ?? ''
  try {
    const parsed = JSON.parse(line) as { url?: string }

    return typeof parsed.url === 'string' && /^http:\/\/127\.0\.0\.1:\d{1,5}\/\?c=[A-Za-z0-9_-]{20,128}$/.test(parsed.url) ? parsed.url : undefined
  } catch {
    return undefined
  }
}

export type ViewerAnswer = { url: string } | { focused: true; port: number }

// What `server.mjs --ensure` printed: a login URL, or `{"focused":true,"port":N}` when it switched an
// already open page to this session (--focus) and minted no code. Undefined for anything else.
export const viewerAnswer = (stdout: string): ViewerAnswer | undefined => {
  const url = viewerUrl(stdout)
  if (url !== undefined) return { url }
  const line = stdout.trim().split('\n').at(-1) ?? ''
  try {
    const parsed = JSON.parse(line) as { focused?: boolean; port?: number }

    return parsed.focused === true && typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
      ? { focused: true, port: parsed.port }
      : undefined
  } catch {
    return undefined
  }
}

// The program that opens a URL in the default browser, by `uname -s`; undefined where there is none.
export const browserOpener = (uname: string): string | undefined => {
  const system = uname.trim()
  if (system === 'Darwin') return 'open'

  return system === 'Linux' ? 'xdg-open' : undefined
}
