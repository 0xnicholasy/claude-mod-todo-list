// Pure logic for the user's edits from the workflow builder: reading the inbox file, picking the
// batches not applied yet, validating and applying one batch atomically as actor 'user', and the
// texts the mod writes back (the ack file, the note for Claude). No `$` here.
import type { Plan, PlanOwner } from '../types'
import { approvePlan, commit } from './approval'
import {
  addNodes,
  checkText,
  MAX_TITLE,
  moveNode,
  OWNERS,
  removeNode,
  updateNodes,
} from './plan'
import type { NodeUpdate, PlanInputNode, PlanResult, PlanStatus } from './plan'
import { clean, cleanBlock } from './sanitize'

export const MAX_MESSAGE = 2000
export const MAX_OPS = 50
export const MAX_ACK_RESULTS = 20
// A batch older than this is not applied: the person has long since stopped looking at it.
export const MAX_BATCH_AGE_MS = 24 * 60 * 60 * 1000

// The biggest inbox file the mod reads. The viewer server stops appending once the file reaches
// MAX_INBOX_BYTES (1 MiB), so its largest file is just under 1 MiB plus one stored line: a body of up to
// MAX_BODY_BYTES (64 KiB) wrapped with seq, at and a newline (viewer/server.mjs). The cap is twice the 1 MiB
// so that file is always read; only a file some other writer grew is skipped. Keep it above that sum.
export const MAX_INBOX_FILE_BYTES = 2 * 1024 * 1024
export const REPLACED_TEXT = 'The plan was replaced since you looked; review it again.'
const MAX_SUMMARY_CHARS = 1500

export type UserPatch = {
  title?: string
  detail?: string
  doneWhen?: string
  owner?: PlanOwner
  status?: PlanStatus
  note?: string
  parallel?: boolean
}

export type UserOp =
  | { op: 'add'; parent: string | null; index?: number; node: PlanInputNode }
  | { op: 'update'; id: string; patch: UserPatch }
  | { op: 'remove'; id: string }
  | { op: 'move'; id: string; parent: string | null; index: number }
  | { op: 'setTitle'; title: string }
  | { op: 'approve'; rev: number }
  | { op: 'message'; text: string }

// One inbox line. `ops` stays unvalidated until the batch is applied, so a bad op is acked as an
// error instead of the whole line vanishing.
// unknown: the ops come from a file another process wrote; each is narrowed in parseUserOp.
export type InboxBatch = { seq: number; at: number; baseRev: number; ops: unknown }

// unknown: parsed JSON of a file the mod does not own; narrowed field by field below.
type Raw = Record<string, unknown>

// unknown: type guard over parsed JSON.
const isRecord = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v)

// Reads the inbox text: one JSON object per line. Lines that are not valid batches (no integer seq,
// bad JSON, a torn last line) are skipped.
export const parseInbox = (text: string): InboxBatch[] => {
  const out: InboxBatch[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(value) || typeof value.seq !== 'number' || !Number.isInteger(value.seq) || value.seq < 1) continue
    out.push({
      seq: value.seq,
      at: typeof value.at === 'number' ? value.at : 0,
      baseRev: typeof value.baseRev === 'number' ? value.baseRev : 0,
      ops: value.ops,
    })
  }

  return out
}

// How far past the last applied batch a seq may be. The viewer numbers batches one by one, so a bigger
// jump is a forged line; applying it would raise `lastApplied` past every later real batch. The viewer
// server uses the same bound (MAX_SEQ_JUMP in viewer/server.mjs; keep the two equal).
export const MAX_SEQ_JUMP = 1000

// The batches with seq above `lastApplied` and within MAX_SEQ_JUMP of it, once each, oldest first.
export const pickNew = (batches: readonly InboxBatch[], lastApplied: number): InboxBatch[] => {
  const seen = new Set<number>()
  const out: InboxBatch[] = []
  for (const b of [...batches].sort((x, y) => x.seq - y.seq)) {
    if (b.seq <= lastApplied || b.seq > lastApplied + MAX_SEQ_JUMP || seen.has(b.seq)) continue
    seen.add(b.seq)
    out.push(b)
  }

  return out
}

// ---- validation of one op -------------------------------------------------------------------

type Parsed<T> = { value: T } | { error: string }

const textField = (obj: Raw, key: string, where: string): Parsed<string | undefined> => {
  const v = obj[key]
  if (v === undefined) return { value: undefined }
  if (typeof v !== 'string') return { error: `${where}${key} must be text` }

  return { value: v }
}

const parentField = (obj: Raw, where: string): Parsed<string | null> => {
  const v = obj.parent
  if (v === null || v === undefined || v === '') return { value: null }
  if (typeof v !== 'string') return { error: `${where}parent must be a step id or null` }

  return { value: v }
}

const ownerField = (obj: Raw, where: string): Parsed<PlanOwner | undefined> => {
  const v = obj.owner
  if (v === undefined) return { value: undefined }
  const owner = OWNERS.find(o => o === v)
  if (owner === undefined) return { error: `${where}owner must be one of ${OWNERS.join(', ')}` }

  return { value: owner }
}

const indexField = (obj: Raw, where: string, required: boolean): Parsed<number | undefined> => {
  const v = obj.index
  if (v === undefined) return required ? { error: `${where}index is required` } : { value: undefined }
  if (typeof v !== 'number' || !Number.isFinite(v)) return { error: `${where}index must be a number` }

  return { value: v }
}

const parseNode = (raw: unknown, where: string, level = 1): Parsed<PlanInputNode> => {
  if (!isRecord(raw)) return { error: `${where} must be an object` }
  if (typeof raw.title !== 'string') return { error: `${where}.title must be text` }
  const node: PlanInputNode = { title: raw.title }
  for (const key of ['detail', 'doneWhen'] as const) {
    const f = textField(raw, key, `${where}.`)
    if ('error' in f) return f
    if (f.value !== undefined) node[key] = f.value
  }
  const owner = ownerField(raw, `${where}.`)
  if ('error' in owner) return owner
  if (owner.value !== undefined) node.owner = owner.value
  if (raw.parallel !== undefined) {
    if (typeof raw.parallel !== 'boolean') return { error: `${where}.parallel must be true or false` }
    node.parallel = raw.parallel
  }
  // A subtree (undo of a delete re-adds one); plan.ts enforces the depth and node limits.
  if (raw.children !== undefined) {
    if (!Array.isArray(raw.children)) return { error: `${where}.children must be a list` }
    if (raw.children.length > 0 && level >= 4) return { error: `${where}.children is too deep` }
    const kids: PlanInputNode[] = []
    for (const [i, child] of raw.children.entries()) {
      const parsed = parseNode(child, `${where}.children[${i}]`, level + 1)
      if ('error' in parsed) return parsed
      kids.push(parsed.value)
    }
    if (kids.length > 0) node.children = kids
  }

  return { value: node }
}

const STATUS_WORDS: readonly PlanStatus[] = ['pending', 'in_progress', 'completed', 'blocked', 'skipped']

const parsePatch = (raw: unknown): Parsed<UserPatch> => {
  if (!isRecord(raw)) return { error: 'patch must be an object' }
  const patch: UserPatch = {}
  for (const key of ['title', 'detail', 'doneWhen', 'note'] as const) {
    const f = textField(raw, key, 'patch.')
    if ('error' in f) return f
    if (f.value !== undefined) patch[key] = f.value
  }
  const owner = ownerField(raw, 'patch.')
  if ('error' in owner) return owner
  if (owner.value !== undefined) patch.owner = owner.value
  if (raw.status !== undefined) {
    const status = STATUS_WORDS.find(s => s === raw.status)
    if (status === undefined) return { error: `patch.status must be one of ${STATUS_WORDS.join(', ')}` }
    patch.status = status
  }
  if (raw.parallel !== undefined) {
    if (typeof raw.parallel !== 'boolean') return { error: 'patch.parallel must be true or false' }
    patch.parallel = raw.parallel
  }
  if (Object.keys(patch).length === 0) return { error: 'patch has nothing to change' }

  return { value: patch }
}

// unknown: one op of an inbox line, written by a process the mod does not control.
export const parseUserOp = (raw: unknown, at: string): Parsed<UserOp> => {
  if (!isRecord(raw)) return { error: `${at} must be an object` }
  switch (raw.op) {
    case 'add': {
      const parent = parentField(raw, `${at}.`)
      if ('error' in parent) return parent
      const index = indexField(raw, `${at}.`, false)
      if ('error' in index) return index
      const node = parseNode(raw.node, `${at}.node`)
      if ('error' in node) return node

      return { value: { op: 'add', parent: parent.value, ...(index.value !== undefined ? { index: index.value } : {}), node: node.value } }
    }
    case 'update': {
      if (typeof raw.id !== 'string') return { error: `${at}.id must be a step id` }
      const patch = parsePatch(raw.patch)
      if ('error' in patch) return { error: `${at}.${patch.error}` }

      return { value: { op: 'update', id: raw.id, patch: patch.value } }
    }
    case 'remove':
      if (typeof raw.id !== 'string') return { error: `${at}.id must be a step id` }

      return { value: { op: 'remove', id: raw.id } }
    case 'move': {
      if (typeof raw.id !== 'string') return { error: `${at}.id must be a step id` }
      const parent = parentField(raw, `${at}.`)
      if ('error' in parent) return parent
      const index = indexField(raw, `${at}.`, true)
      if ('error' in index) return index

      return { value: { op: 'move', id: raw.id, parent: parent.value, index: index.value ?? 0 } }
    }
    case 'setTitle':
      if (typeof raw.title !== 'string') return { error: `${at}.title must be text` }

      return { value: { op: 'setTitle', title: raw.title } }
    case 'approve':
      if (typeof raw.rev !== 'number' || !Number.isInteger(raw.rev)) return { error: `${at}.rev must be a whole number` }

      return { value: { op: 'approve', rev: raw.rev } }
    case 'message':
      if (typeof raw.text !== 'string') return { error: `${at}.text must be text` }

      return { value: { op: 'message', text: raw.text } }
    default:
      return { error: `${at} has an unknown op` }
  }
}

// ---- applying a batch -----------------------------------------------------------------------

export type BatchOutcome =
  | {
      ok: true
      plan: Plan
      // One short phrase per change, for the note to Claude. Empty when the plan did not change.
      changes: string[]
      // Set when the batch approved the plan and the approval is new.
      approved: { rev: number } | null
      messages: string[]
    }
  | { ok: false; error: string }

const ownerWord = (owner: PlanOwner | undefined): string =>
  owner === 'user' ? 'the user' : owner === 'both' ? 'you and the user' : 'you'

// JSON quoting escapes any quote or backslash in the title, so the text cannot close the quotation
// and pass for an instruction.
// A title is quoted up to QUOTE_CHARS characters; a longer one is cut in the change list.
export const QUOTE_CHARS = 60
const quote = (title: string): string => JSON.stringify(clean(title).slice(0, QUOTE_CHARS))

// Which fields of a node the patch really changes, named as Claude reads them.
const patchChanges = (plan: Plan, id: string, patch: UserPatch): string[] => {
  const node = plan.nodes.find(n => n.id === id)
  if (node === undefined) return []
  const out: string[] = []
  const differs = (next: string | undefined, prev: string | undefined): boolean => next !== undefined && clean(next) !== clean(prev ?? '')
  if (differs(patch.title, node.title)) out.push(`changed title of ${id} to ${quote(patch.title ?? '')}`)
  if (patch.detail !== undefined && cleanBlock(patch.detail) !== (node.detail ?? '')) out.push(`changed how of ${id}`)
  if (differs(patch.doneWhen, node.doneWhen)) out.push(`changed done when of ${id}`)
  if (patch.owner !== undefined && patch.owner !== (node.owner ?? 'claude')) out.push(`set owner of ${id} to ${ownerWord(patch.owner)}`)
  if (patch.status !== undefined && patch.status !== node.status) out.push(`set status of ${id} to ${patch.status}`)
  if (differs(patch.note, node.note)) out.push(`changed note of ${id}`)
  if (patch.parallel !== undefined && patch.parallel !== (node.parallel === true)) out.push(`set parallel of ${id} to ${patch.parallel}`)

  return out
}

// Applies every op of one batch to `plan` as the user, all or nothing. Plan ops reuse plan.ts, so
// the same limits (lengths, depth, node count) and id handling apply. An `approve` op is checked
// against the plan's latest change by Claude (approvePlan), then applies to the plan as the batch
// leaves it.
export const applyBatch = (plan: Plan, batch: InboxBatch, now: number): BatchOutcome => {
  if (!Array.isArray(batch.ops) || batch.ops.length === 0) return { ok: false, error: 'the batch has no ops' }
  if (batch.ops.length > MAX_OPS) return { ok: false, error: `the batch has more than ${MAX_OPS} ops` }
  // A negative or non-finite `at` is no valid time: it is answered like an old batch, never let past the age check.
  if (!Number.isFinite(batch.at) || batch.at < 0 || now - batch.at > MAX_BATCH_AGE_MS) return { ok: false, error: 'Edit too old' }
  let work = plan
  const changes: string[] = []
  const messages: string[] = []
  let approveRev: number | null = null
  for (const [i, raw] of (batch.ops as unknown[]).entries()) {
    const parsed = parseUserOp(raw, `ops[${i}]`)
    if ('error' in parsed) return { ok: false, error: parsed.error }
    const op = parsed.value
    // A batch written before the plan was replaced (a new `set`, or /todo clear) names ids that now
    // mean other steps.
    if (batch.baseRev < (plan.structureRev ?? 0) && (op.op === 'update' || op.op === 'remove' || op.op === 'move' || (op.op === 'add' && op.parent !== null))) {
      return { ok: false, error: REPLACED_TEXT }
    }
    if (op.op === 'approve') {
      approveRev = op.rev
      continue
    }
    if (op.op === 'message') {
      const text = checkText('message', op.text, MAX_MESSAGE, false, true)
      if ('error' in text) return { ok: false, error: text.error }
      messages.push(text.text)
      continue
    }
    if (op.op === 'setTitle') {
      const t = checkText('plan title', op.title, MAX_TITLE, false)
      if ('error' in t) return { ok: false, error: `ops[${i}]: ${t.error}` }
      if (t.text !== work.title) changes.push(`renamed the plan to ${quote(t.text)}`)
      work = { ...work, title: t.text }
      continue
    }
    const before = work
    let result: PlanResult
    if (op.op === 'add') result = addNodes(work, op.parent, [op.node], now, 'user', op.index)
    else if (op.op === 'update') result = updateNodes(work, [{ id: op.id, ...op.patch } satisfies NodeUpdate], now, 'user')
    else if (op.op === 'remove') result = removeNode(work, op.id, now, 'user')
    else result = moveNode(work, op.id, op.parent, op.index, now, 'user')
    if ('error' in result) return { ok: false, error: `ops[${i}]: ${result.error}` }
    work = result.plan
    for (const note of result.notes ?? []) changes.push(note)
    if (op.op === 'add') {
      const known = new Set(before.nodes.map(n => n.id))
      for (const n of work.nodes.filter(x => !known.has(x.id))) changes.push(`added ${n.id} ${quote(n.title)} (owner: ${ownerWord(n.owner)})`)
    } else if (op.op === 'update') changes.push(...patchChanges(before, op.id, op.patch))
    else if (op.op === 'remove') {
      // The title of a removed step may be Claude's own text, so only the id is named.
      changes.push(`removed ${op.id}`)
    } else if (op.op === 'move') changes.push(`moved ${op.id} ${op.parent === null ? 'to the top level' : `under ${op.parent}`}`)
  }
  let out = commit(plan, work, 'user', now)
  let approved: { rev: number } | null = null
  if (approveRev !== null) {
    const done = approvePlan(out, approveRev, now)
    if ('error' in done) return { ok: false, error: done.error }
    out = done.plan
    if (done.changed) approved = { rev: out.rev }
  }

  return { ok: true, plan: out, changes: out === plan ? [] : changes, approved, messages }
}

// ---- texts ----------------------------------------------------------------------------------

// The note appended to the conversation when the user changed the plan mid-run.
// `planText` is '' when the model already holds the plan, or the edit shows fully in the change list.
// True when the change list is longer than the note carries, so the note cuts it.
export const changesCut = (changes: readonly string[]): boolean => changes.join('; ').length > MAX_SUMMARY_CHARS

export const editNote = (changes: readonly string[], planText: string): string => {
  let list = changes.join('; ')
  if (changesCut(changes)) list = `${list.slice(0, MAX_SUMMARY_CHARS - 3)}...`

  // The change list holds only what the user typed (cleaned) and ids; the plan below it can hold Claude's
  // own text, so it sits in a delimited block.
  const head = `The user edited the plan in the workflow builder: ${list}.`

  return planText === '' ? head : `${head}\nCurrent plan:\n-----\n${planText}\n-----`
}

export const messageText = (text: string, planText: string): string =>
  planText === '' ? `Message from the workflow builder: ${text}` : `Message from the workflow builder: ${text}\n\n${planText}`

// ---- the ack file ---------------------------------------------------------------------------

export type AckResult = { seq: number; ok: boolean; error?: string; warning?: string }
export type Ack = { seq: number; results: AckResult[] }

export const emptyAck = (): Ack => ({ seq: 0, results: [] })

// Reads the ack file text back; anything unreadable is an empty ack (nothing applied yet).
export const parseAck = (text: string): Ack => {
  try {
    const value: unknown = JSON.parse(text)
    if (!isRecord(value) || typeof value.seq !== 'number' || !Number.isInteger(value.seq) || value.seq < 0) return emptyAck()
    const results: AckResult[] = []
    if (Array.isArray(value.results)) {
      for (const r of value.results) {
        if (!isRecord(r) || typeof r.seq !== 'number') continue
        results.push(
          r.ok === true
            ? { seq: r.seq, ok: true, ...(typeof r.warning === 'string' ? { warning: r.warning } : {}) }
            : { seq: r.seq, ok: false, error: typeof r.error === 'string' ? r.error : 'failed' },
        )
      }
    }

    return { seq: value.seq, results: results.slice(-MAX_ACK_RESULTS) }
  } catch {
    return emptyAck()
  }
}

export const withResult = (ack: Ack, result: AckResult): Ack => ({
  seq: Math.max(ack.seq, result.seq),
  results: [...ack.results.filter(r => r.seq !== result.seq), result].slice(-MAX_ACK_RESULTS),
})

export const ackText = (ack: Ack): string => JSON.stringify(ack)
