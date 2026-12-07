import {
  addNodes,
  currentNode,
  depthIn,
  MAX_DEPTH,
  MAX_DETAIL,
  MAX_DONE_WHEN,
  MAX_NOTE,
  MAX_TITLE,
  moveNode,
  OWNERS,
  progress,
  removeNode,
  setPlan,
  updateNodes,
} from './plan'
import type { NodeUpdate, Plan, PlanInputNode, PlanNode, PlanOwner, PlanStatus } from './plan'
import { clean } from './sanitize'

export const PLAN_TOOL_SHORT_NAME = 'plan'

export const MAX_FORMAT_CHARS = 4000

export const PLAN_OPS = ['set', 'add', 'update', 'remove', 'move', 'show'] as const
export type PlanOpName = (typeof PLAN_OPS)[number]

const PLAN_STATUSES: readonly PlanStatus[] = ['pending', 'in_progress', 'completed', 'blocked', 'skipped']

// Sent with every request, so every word costs on every turn: each rule is stated once, here or in the
// gate's system-prompt line (gate.ts INSTRUCTION_TEXT), never in both.
export const PLAN_TOOL_DESCRIPTION = [
  'Plan tree for the current task.',
  'Ops: set (title and nodes, children up to 3 levels), add (nodes under parent, or top level), update (leaves only: status and fields), remove (id and subtree), move (id to parent at index), show (whole tree, or one step in full by id).',
  'Give every step a title, detail (how) and doneWhen.',
  'A parent takes its status from its children: one leaf in_progress outside a parallel group, completed as soon as it is done; blocked or skipped with a note saying why (when a requirement is unclear, ask, and use the question as the note).',
  'Steps under a "parallel": true parent run concurrently (several Agent calls in one message).',
  'owner "user" or "both" marks steps the person does; never complete a user step.',
  'When the plan tool result says the plan is waiting for the user\'s approval, end the turn and ask the person to review it in the workflow builder; do not start until approved. Otherwise carry on with the work.',
].join(' ')

// unknown: a JSON Schema fragment is free-form JSON that the engine passes through untouched, so no narrower type exists.
type SchemaNode = Record<string, unknown>

// Written out level by level because the schema must not use $ref. Only the first level carries
// descriptions: the nested levels repeat the same fields, and the schema rides every request.
const nodeSchema = (levels: number, described = true): SchemaNode => {
  const say = (text: string): { description?: string } => (described ? { description: text } : {})
  const properties: Record<string, SchemaNode> = {
    title: { type: 'string', ...say(`At most ${MAX_TITLE} characters`) },
    activeForm: { type: 'string', ...say('Shown while running, e.g. "Writing tests"') },
    detail: { type: 'string', ...say(`How, at most ${MAX_DETAIL} characters`) },
    doneWhen: { type: 'string', ...say(`At most ${MAX_DONE_WHEN} characters`) },
    owner: { type: 'string', enum: [...OWNERS] },
    parallel: { type: 'boolean', ...say('Children may run concurrently; parents only') },
  }
  if (levels > 1) properties.children = { type: 'array', items: nodeSchema(levels - 1, false) }

  return { type: 'object', properties, required: ['title'] }
}

// JSON Schema is open-ended data, hence the Record<string, unknown> shape the ToolSpec type itself uses.
export const PLAN_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: [...PLAN_OPS] },
    title: { type: 'string', description: 'Plan title (set)' },
    nodes: { type: 'array', description: 'set, add', items: nodeSchema(MAX_DEPTH) },
    parent: { type: 'string', description: 'Node id such as "2.1"; omit for top level (add, move)' },
    updates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: [...PLAN_STATUSES] },
          title: { type: 'string' },
          detail: { type: 'string', description: 'Empty text clears' },
          doneWhen: { type: 'string', description: 'Empty text clears' },
          owner: { type: 'string', enum: [...OWNERS] },
          parallel: { type: 'boolean', description: 'Parents only' },
          note: { type: 'string', description: `Why blocked or skipped, at most ${MAX_NOTE} characters; empty text clears` },
        },
        required: ['id'],
      },
    },
    id: { type: 'string', description: 'remove, move, show' },
    index: { type: 'number', description: 'Position among new siblings from 0 (move); omit for last' },
  },
  required: ['op'],
}

export type PlanOp =
  | { op: 'set'; title: string; nodes: PlanInputNode[] }
  | { op: 'add'; parent: string | null; nodes: PlanInputNode[] }
  | { op: 'update'; updates: NodeUpdate[] }
  | { op: 'remove'; id: string }
  | { op: 'move'; id: string; parent: string | null; index: number }
  | { op: 'show'; id?: string }

// Only ops that write the plan count as planning for the gate (D2). `show` is read-only, so it
// must not let the model bypass the gate on an empty plan.
export const touchesPlan = (op: PlanOp): boolean => op.op !== 'show'

export type ParsedPlanInput = { parsed: PlanOp } | { error: string }

export type PlanApplied = { plan: Plan; text: string } | { error: string }

const fail = (message: string): { error: string } => ({ error: `Error: ${message}` })

// tool.call arguments arrive as McpToolCallInputFallback (loose keys), so every field is checked here.
// unknown is genuinely needed: nothing about the model's JSON is known until it is narrowed.
type Raw = Record<string, unknown>

// unknown: type guard over untrusted model input.
const isRecord = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v)

// unknown: the value is read from untrusted model input and narrowed to string here.
const stringField = (obj: Raw, key: string, where: string): { value: string | undefined } | { error: string } => {
  const v = obj[key]
  if (v === undefined) return { value: undefined }
  if (typeof v !== 'string') return fail(`${where}${key} must be a string, got ${describe(v)}`)

  return { value: v }
}

// unknown: only reports the runtime type of untrusted model input in an error message.
const boolField = (obj: Raw, key: string, where: string): { value: boolean | undefined } | { error: string } => {
  const v = obj[key]
  if (v === undefined) return { value: undefined }
  if (typeof v !== 'boolean') return fail(`${where}${key} must be a boolean, got ${describe(v)}`)

  return { value: v }
}

const describe = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'an array' : `a ${typeof v}`)

// unknown: the owner is read from untrusted model input and narrowed to the three allowed words.
const ownerField = (obj: Raw, where: string): { value: PlanOwner | undefined } | { error: string } => {
  const v = obj.owner
  if (v === undefined) return { value: undefined }
  if (typeof v !== 'string') return fail(`${where}owner must be a string, got ${describe(v)}`)
  const owner = OWNERS.find(o => o === v)
  if (owner === undefined) return fail(`${where}owner "${clean(v)}" is unknown; use ${OWNERS.join(', ')}`)

  return { value: owner }
}

// unknown: nodes arrive as untrusted model input and are validated element by element.
const parseNodes = (raw: unknown, maxLevels: number, where: string, level = 1): { nodes: PlanInputNode[] } | { error: string } => {
  if (!Array.isArray(raw)) return fail(`${where} must be an array, got ${describe(raw)}`)
  const nodes: PlanInputNode[] = []
  for (const [i, item] of raw.entries()) {
    const at = `${where}[${i}]`
    if (!isRecord(item)) return fail(`${at} must be an object, got ${describe(item)}`)
    if (typeof item.title !== 'string') return fail(`${at}.title must be a string, got ${describe(item.title)}`)
    const node: PlanInputNode = { title: item.title }
    const form = stringField(item, 'activeForm', `${at}.`)
    if ('error' in form) return form
    if (form.value !== undefined) node.activeForm = form.value
    const detail = stringField(item, 'detail', `${at}.`)
    if ('error' in detail) return detail
    if (detail.value !== undefined) node.detail = detail.value
    const doneWhen = stringField(item, 'doneWhen', `${at}.`)
    if ('error' in doneWhen) return doneWhen
    if (doneWhen.value !== undefined) node.doneWhen = doneWhen.value
    const owner = ownerField(item, `${at}.`)
    if ('error' in owner) return owner
    if (owner.value !== undefined) node.owner = owner.value
    const par = boolField(item, 'parallel', `${at}.`)
    if ('error' in par) return par
    if (par.value !== undefined) node.parallel = par.value
    if (item.children !== undefined) {
      if (!Array.isArray(item.children)) return fail(`${at}.children must be an array, got ${describe(item.children)}`)
      if (item.children.length > 0) {
        if (level >= maxLevels) return fail(`${at}.children is too deep: the plan allows ${MAX_DEPTH} levels in total, depth ${level + 1} is not allowed here`)
        const kids = parseNodes(item.children, maxLevels, `${at}.children`, level + 1)
        if ('error' in kids) return kids
        node.children = kids.nodes
      }
    }
    nodes.push(node)
  }

  return { nodes }
}

// unknown: updates arrive as untrusted model input and are validated element by element.
const parseUpdates = (raw: unknown): { updates: NodeUpdate[] } | { error: string } => {
  if (!Array.isArray(raw)) return fail(`updates must be an array, got ${describe(raw)}`)
  const updates: NodeUpdate[] = []
  for (const [i, item] of raw.entries()) {
    const at = `updates[${i}]`
    if (!isRecord(item)) return fail(`${at} must be an object, got ${describe(item)}`)
    if (typeof item.id !== 'string') return fail(`${at}.id must be a string, got ${describe(item.id)}`)
    const update: NodeUpdate = { id: item.id }
    if (item.status !== undefined) {
      if (typeof item.status !== 'string') return fail(`${at}.status must be a string, got ${describe(item.status)}`)
      const status = PLAN_STATUSES.find(s => s === item.status)
      if (status === undefined) return fail(`${at}.status "${clean(item.status)}" is unknown; use ${PLAN_STATUSES.join(', ')}`)
      update.status = status
    }
    const title = stringField(item, 'title', `${at}.`)
    if ('error' in title) return title
    if (title.value !== undefined) update.title = title.value
    const note = stringField(item, 'note', `${at}.`)
    if ('error' in note) return note
    if (note.value !== undefined) update.note = note.value
    const detail = stringField(item, 'detail', `${at}.`)
    if ('error' in detail) return detail
    if (detail.value !== undefined) update.detail = detail.value
    const doneWhen = stringField(item, 'doneWhen', `${at}.`)
    if ('error' in doneWhen) return doneWhen
    if (doneWhen.value !== undefined) update.doneWhen = doneWhen.value
    const owner = ownerField(item, `${at}.`)
    if ('error' in owner) return owner
    if (owner.value !== undefined) update.owner = owner.value
    const par = boolField(item, 'parallel', `${at}.`)
    if ('error' in par) return par
    if (par.value !== undefined) update.parallel = par.value
    updates.push(update)
  }

  return { updates }
}

// unknown: raw is the loose tool.call input (McpToolCallInputFallback), validated here before any typed use.
export const parsePlanInput = (raw: unknown): ParsedPlanInput => {
  if (!isRecord(raw)) return fail(`the plan tool takes an object with an "op" field, got ${describe(raw)}`)
  if (raw.op === undefined) return fail(`missing "op"; use one of ${PLAN_OPS.join(', ')}`)
  if (typeof raw.op !== 'string') return fail(`"op" must be a string, got ${describe(raw.op)}`)
  const op = PLAN_OPS.find(o => o === raw.op)
  if (op === undefined) return fail(`unknown op "${clean(raw.op)}"; use one of ${PLAN_OPS.join(', ')}`)

  switch (op) {
    case 'set': {
      if (typeof raw.title !== 'string') return fail(`op set needs a "title" string, got ${describe(raw.title)}`)
      if (raw.nodes === undefined) return fail('op set needs "nodes"')
      const made = parseNodes(raw.nodes, MAX_DEPTH, 'nodes')
      if ('error' in made) return made

      return { parsed: { op, title: raw.title, nodes: made.nodes } }
    }
    case 'add': {
      if (raw.nodes === undefined) return fail('op add needs "nodes"')
      const parent = stringField(raw, 'parent', '')
      if ('error' in parent) return parent
      const parentId = parent.value === undefined || parent.value === '' ? null : parent.value
      // The depth of the parent is judged by addNodes, which follows the parent chain (an id's length
      // says nothing once a node has moved).
      const made = parseNodes(raw.nodes, MAX_DEPTH, 'nodes')
      if ('error' in made) return made

      return { parsed: { op, parent: parentId, nodes: made.nodes } }
    }
    case 'update': {
      if (raw.updates === undefined) return fail('op update needs "updates"')
      const made = parseUpdates(raw.updates)
      if ('error' in made) return made

      return { parsed: { op, updates: made.updates } }
    }
    case 'remove': {
      if (typeof raw.id !== 'string') return fail(`op remove needs an "id" string, got ${describe(raw.id)}`)

      return { parsed: { op, id: raw.id } }
    }
    case 'move': {
      if (typeof raw.id !== 'string') return fail(`op move needs an "id" string, got ${describe(raw.id)}`)
      const parent = stringField(raw, 'parent', '')
      if ('error' in parent) return parent
      if (raw.index !== undefined && (typeof raw.index !== 'number' || !Number.isFinite(raw.index))) {
        return fail(`index must be a number, got ${describe(raw.index)}`)
      }

      return {
        parsed: { op, id: raw.id, parent: parent.value === undefined || parent.value === '' ? null : parent.value, index: raw.index ?? Number.MAX_SAFE_INTEGER },
      }
    }
    case 'show': {
      const id = stringField(raw, 'id', '')
      if ('error' in id) return id

      return { parsed: id.value === undefined || id.value === '' ? { op } : { op, id: id.value } }
    }
  }
}

const STATUS_WORD: Record<PlanStatus, string> = {
  pending: 'pending',
  in_progress: 'in_progress',
  completed: 'completed',
  blocked: 'blocked',
  skipped: 'skipped',
}

const OWNER_TAG: Record<PlanOwner, string> = { claude: '', user: ' (owner: user)', both: ' (owner: user and Claude)' }

// Longest how-to or acceptance text a listing carries; `show` with an id has the whole text.
const LIST_TEXT_CHARS = 400
const SHOW_HINT = 'Use op "show" with an id for a step\'s full detail.'

const clip = (text: string): string => (text.length > LIST_TEXT_CHARS ? `${text.slice(0, LIST_TEXT_CHARS - 3)}...` : text)

// One node as the model reads it in a listing: its line, and for the step being worked on its
// how and done-when lines too.
const blockFor = (plan: Plan, n: PlanNode, withDetail: boolean): string[] => {
  const note = n.note === undefined ? '' : ` (${clean(n.note)})`
  const par = n.parallel === true ? ' [parallel]' : ''
  const pad = '  '.repeat(depthIn(plan.nodes, n.id) - 1)
  const lines = [`${pad}${n.id} [${STATUS_WORD[n.status]}]${OWNER_TAG[n.owner ?? 'claude']} ${clean(n.title)}${par}${note}`]
  if (withDetail && n.detail !== undefined) lines.push(...clip(n.detail).split('\n').map(l => `${pad}  how: ${clean(l)}`))
  if (withDetail && n.doneWhen !== undefined) lines.push(`${pad}  done when: ${clip(clean(n.doneWhen))}`)

  return lines
}

// One step in full, for op show with an id.
export const formatNode = (plan: Plan, id: string): string => {
  const n = plan.nodes.find(x => x.id === id)
  if (n === undefined) return `Error: unknown id "${clean(id)}"; valid ids: ${plan.nodes.map(x => x.id).join(', ')}`
  const lines = [`Step ${n.id} [${STATUS_WORD[n.status]}] owner: ${n.owner ?? 'claude'}`, `What: ${clean(n.title)}`]
  lines.push(`How: ${n.detail === undefined ? '(none)' : n.detail}`)
  lines.push(`Done when: ${n.doneWhen === undefined ? '(none)' : clean(n.doneWhen)}`)
  if (n.note !== undefined) lines.push(`Note: ${clean(n.note)}`)
  // A parent lists its substeps, the way to see what a collapsed finished subtree holds.
  const below = descendantsOf(plan, n.id)
  if (below.length > 0) lines.push('Substeps:', ...below.flatMap(d => blockFor(plan, d, false)))

  return lines.join('\n')
}

const descendantsOf = (plan: Plan, id: string): PlanNode[] => {
  const out: PlanNode[] = []
  const walk = (parent: string): void => {
    for (const n of plan.nodes) {
      if (n.parentId !== parent) continue
      out.push(n)
      walk(n.id)
    }
  }
  walk(id)

  return out
}

const leavesUnder = (plan: Plan, id: string): PlanNode[] => descendantsOf(plan, id).filter(n => !plan.nodes.some(k => k.parentId === n.id))

// Plain text, one node per line, indented by depth: `2.1 [in_progress] Title (note)`. Every node has
// its id, status, owner (when not Claude) and title; only the in_progress leaves and the first
// pending leaf carry their how and done-when text. A finished subtree is one line with a count of the
// substeps it hides. No ANSI, capped.
export const formatForModel = (plan: Plan): string => {
  if (plan.nodes.length === 0) return 'No plan yet. Call op "set" with a title and nodes to create one.'
  const { done, total } = progress(plan)
  const head = `Plan: ${clean(plan.title)} (${done}/${total} done)`
  const hasText = plan.nodes.some(n => n.detail !== undefined || n.doneWhen !== undefined)
  const footer = hasText ? `\n${SHOW_HINT}` : ''
  const leafIds = new Set(plan.nodes.filter(n => !plan.nodes.some(k => k.parentId === n.id)).map(n => n.id))
  const firstPending = plan.nodes.find(n => leafIds.has(n.id) && n.status === 'pending')
  const withDetail = (n: PlanNode): boolean =>
    leafIds.has(n.id) && (n.status === 'in_progress' || n.id === firstPending?.id)
  // A finished subtree (a parent whose leaves are all completed or skipped) prints as its own line and a count.
  const finished = (n: PlanNode): boolean => {
    const under = leavesUnder(plan, n.id)

    // A skipped step with a note keeps its reason in view, so its subtree stays listed.
    return (
      under.length > 0 &&
      under.every(l => l.status === 'completed' || l.status === 'skipped') &&
      !under.some(l => l.status === 'skipped' && l.note !== undefined)
    )
  }
  const hiddenUnder = new Map<string, number>()
  const hidden = new Set<string>()
  for (const n of plan.nodes) {
    if (hidden.has(n.id) || leafIds.has(n.id) || !finished(n)) continue
    const below = descendantsOf(plan, n.id)
    hiddenUnder.set(n.id, below.length)
    for (const d of below) hidden.add(d.id)
  }
  const blocks = plan.nodes
    .filter(n => !hidden.has(n.id))
    .map(n => {
      const lines = blockFor(plan, n, withDetail(n))
      const count = hiddenUnder.get(n.id)
      if (count !== undefined && lines[0] !== undefined) lines[0] += ` (${count} finished sub-steps hidden; show ${n.id} to list)`

      return lines.join('\n')
    })
  const out = [head]
  let size = head.length + footer.length
  for (const [i, block] of blocks.entries()) {
    const left = blocks.length - i
    const tail = `\n... ${left} more nodes not shown; use op "show" after removing finished nodes`
    const fits = left === 1 ? size + 1 + block.length <= MAX_FORMAT_CHARS : size + 1 + block.length + tail.length <= MAX_FORMAT_CHARS
    if (!fits) {
      out.push(tail.slice(1))

      return (out.join('\n') + footer).slice(0, MAX_FORMAT_CHARS)
    }
    out.push(block)
    size += 1 + block.length
  }

  return (out.join('\n') + footer).slice(0, MAX_FORMAT_CHARS)
}

// The reply to an update op: what changed and where the plan stands, not the tree. The model made the
// change itself and already holds the tree.
const MAX_BLOCKED_IDS = 8

export const formatUpdateResult = (plan: Plan, updates: readonly NodeUpdate[]): string => {
  const counts = new Map<PlanStatus, number>()
  for (const u of updates) if (u.status !== undefined) counts.set(u.status, (counts.get(u.status) ?? 0) + 1)
  const changed = [...counts].map(([status, n]) => `${n} ${status}`).join(', ')
  const { done, total } = progress(plan)
  const cur = currentNode(plan)
  const blocked = plan.nodes.filter(n => n.status === 'blocked' && !plan.nodes.some(k => k.parentId === n.id)).map(n => n.id)
  const none = blocked.length === 0 ? 'no step left' : `no step ready; ${blocked.length} blocked: ${blocked.slice(0, MAX_BLOCKED_IDS).join(', ')}${blocked.length > MAX_BLOCKED_IDS ? ', ...' : ''}`
  // The next step's line is the tree's own header line (status, owner tag, [parallel] and note), without its indent.
  const block = cur === null ? [] : blockFor(plan, cur, true)
  const next = cur === null ? none : `next: ${(block[0] ?? '').trimStart()}`
  const head = changed === '' ? `Updated ${updates.length} step${updates.length === 1 ? '' : 's'}.` : `Updated: ${changed}.`

  // The next step's how and done-when, in the tree's format: the tree shows them for the current step only.
  const detail = block.slice(1)

  return [`${head} Plan ${done}/${total} done; ${next}`, ...detail].join('\n')
}

// `fullTree` makes an update answer with the whole tree, for a model that does not hold the current one
// (after a compaction, or after an edit it was not told about). Every other op answers with the tree.
export const applyPlanOp = (plan: Plan, op: PlanOp, now: number, fullTree = false): PlanApplied => {
  if (op.op === 'show') {
    if (op.id === undefined) return { plan, text: formatForModel(plan) }
    const text = formatNode(plan, op.id)

    return text.startsWith('Error:') ? { error: text } : { plan, text }
  }
  const result =
    op.op === 'set'
      ? setPlan(plan, op.title, op.nodes, now)
      : op.op === 'add'
        ? addNodes(plan, op.parent, op.nodes, now)
        : op.op === 'update'
          ? updateNodes(plan, op.updates, now)
          : op.op === 'move'
            ? moveNode(plan, op.id, op.parent, op.index, now)
            : removeNode(plan, op.id, now)
  if ('error' in result) return fail(result.error)
  const notes = result.notes === undefined || result.notes.length === 0 ? '' : `\n${result.notes.join('\n')}`
  const body = op.op === 'update' && !fullTree ? formatUpdateResult(result.plan, op.updates) : formatForModel(result.plan)

  return { plan: result.plan, text: body + notes }
}
