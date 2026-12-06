// Pure plan-tree logic: reducers, rollup, progress and the current node.
// No `$` here: register.tsx reads and writes the atoms and passes plain data in.
//
// Shape: the plan is a flat node list with `parentId` and stable path ids ("2", "2.1", "2.1.3").
// The list is always kept in tree (pre-order) order. Every op returns `{ plan } | { error }`
// and never throws; an op that fails changes nothing.
import type { Plan, PlanActor, PlanNode, PlanOwner, PlanStatus } from '../types'
import { clean, cleanBlock } from './sanitize'

export type { Plan, PlanActor, PlanNode, PlanOwner, PlanStatus }

export const MAX_DEPTH = 3
export const MAX_NODES = 60
export const MAX_TITLE = 120
export const MAX_NOTE = 200
export const MAX_DETAIL = 2000
export const MAX_DONE_WHEN = 400

// setPlan and addNodes take nested input: { title, activeForm?, children? }. It becomes flat
// nodes whose ids are paths ("1", "1.1", "1.1.1") handed out in input order. The plan tool
// parser (T03) turns tool input into this shape.
export type PlanInputNode = {
  title: string
  activeForm?: string
  detail?: string
  doneWhen?: string
  owner?: PlanOwner
  parallel?: boolean
  children?: PlanInputNode[]
}

export type NodeUpdate = {
  id: string
  status?: PlanStatus
  title?: string
  note?: string
  parallel?: boolean
  detail?: string
  doneWhen?: string
  owner?: PlanOwner
}

// `notes` are plain sentences for the model about what an op did beyond its face value (a split step).
export type PlanResult = { plan: Plan; notes?: string[] } | { error: string }

export const emptyPlan = (): Plan => ({ title: '', nodes: [], issued: [], rev: 0, approval: { state: 'none', approvedRev: 0, approvedAt: 0 } })

export const STATUSES: readonly PlanStatus[] = ['pending', 'in_progress', 'completed', 'blocked', 'skipped']
export const OWNERS: readonly PlanOwner[] = ['claude', 'user', 'both']

// Depth follows the parent chain, not the id: a moved node keeps its id.
export const depthIn = (nodes: readonly PlanNode[], id: string): number => {
  const byId = new Map(nodes.map(n => [n.id, n]))
  let depth = 1
  let parent = byId.get(id)?.parentId ?? null
  while (parent !== null && depth <= MAX_DEPTH + 1) {
    depth += 1
    parent = byId.get(parent)?.parentId ?? null
  }

  return depth
}

// The ids under `id`, by parent links, not including it.
const descendantIds = (nodes: readonly PlanNode[], id: string): Set<string> => {
  const out = new Set<string>()
  const queue = [id]
  while (queue.length > 0) {
    const cur = queue.pop() as string
    for (const n of nodes) {
      if (n.parentId === cur && !out.has(n.id)) {
        out.add(n.id)
        queue.push(n.id)
      }
    }
  }

  return out
}

// Height of the subtree rooted at `id`: 1 for a leaf.
const heightOf = (nodes: readonly PlanNode[], id: string): number => {
  const kids = nodes.filter(n => n.parentId === id)

  return kids.length === 0 ? 1 : 1 + Math.max(...kids.map(k => heightOf(nodes, k.id)))
}

// Numeric path order, so "2" < "2.1" < "2.10" < "10".
const compareIds = (a: string, b: string): number => {
  const x = a.split('.')
  const y = b.split('.')
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = Number(x[i]) - Number(y[i])
    if (d !== 0 && !Number.isNaN(d)) return d
  }

  return x.length - y.length
}

export const orderOf = (n: PlanNode): number => n.order ?? (Number(n.id.split('.').pop()) || 0)

const compareSiblings = (a: PlanNode, b: PlanNode): number => orderOf(a) - orderOf(b) || compareIds(a.id, b.id)

// Tree (pre-order) order: siblings by `order` (else the last number of the id), then by id. A node
// whose parent is missing is placed last, so nothing is lost.
export const sortNodes = (nodes: PlanNode[]): PlanNode[] => {
  const ids = new Set(nodes.map(n => n.id))
  const byParent = new Map<string, PlanNode[]>()
  for (const n of nodes) {
    const key = n.parentId !== null && ids.has(n.parentId) ? n.parentId : ''
    byParent.set(key, [...(byParent.get(key) ?? []), n])
  }
  const out: PlanNode[] = []
  const walk = (key: string): void => {
    for (const n of [...(byParent.get(key) ?? [])].sort(compareSiblings)) {
      out.push(n)
      walk(n.id)
    }
  }
  walk('')

  return out
}

// Highest `order` in use per parent ('' is the top level), so a new node goes last.
export const orderCounters = (nodes: readonly PlanNode[]): Map<string, number> => {
  const counters = new Map<string, number>()
  for (const n of nodes) {
    const key = n.parentId ?? ''
    counters.set(key, Math.max(counters.get(key) ?? 0, orderOf(n)))
  }

  return counters
}

// Puts `moving` (ids already in `nodes`) at `index` among the children of `parentId`, then renumbers
// that sibling list 1..n. Returns new node objects only for siblings whose order changed.
const placeAmong = (nodes: readonly PlanNode[], parentId: string | null, moving: readonly string[], index: number): PlanNode[] => {
  const siblings = nodes.filter(n => n.parentId === parentId && !moving.includes(n.id)).sort(compareSiblings)
  const movers = moving.map(id => nodes.find(n => n.id === id)).filter((n): n is PlanNode => n !== undefined)
  const at = Math.max(0, Math.min(Number.isFinite(index) ? Math.trunc(index) : siblings.length, siblings.length))
  const list = [...siblings.slice(0, at), ...movers, ...siblings.slice(at)]
  const orderById = new Map(list.map((n, i) => [n.id, i + 1]))

  return nodes.map(n => (orderById.has(n.id) && n.order !== orderById.get(n.id) ? { ...n, order: orderById.get(n.id) } : n))
}

const childrenOf = (nodes: readonly PlanNode[], id: string): PlanNode[] =>
  nodes.filter(n => n.parentId === id)

const isLeaf = (nodes: readonly PlanNode[], id: string): boolean => !nodes.some(n => n.parentId === id)

const leaves = (plan: Plan): PlanNode[] => plan.nodes.filter(n => isLeaf(plan.nodes, n.id))

const validIds = (plan: Pick<Plan, 'nodes'>): string =>
  plan.nodes.length === 0 ? 'the plan has no nodes' : `valid ids: ${plan.nodes.map(n => n.id).join(', ')}`

// Cleans a title or form and checks the length limit. Returns the text or an error.
export const checkText = (
  label: string,
  raw: string,
  max: number,
  allowEmpty: boolean,
  multiline = false,
): { text: string } | { error: string } => {
  if (typeof raw !== 'string') return { error: `${label} must be text` }
  const text = multiline ? cleanBlock(raw) : clean(raw)
  if (text === '' && !allowEmpty) return { error: `${label} is empty` }
  if (text.length > max) return { error: `${label} is ${text.length} characters, the limit is ${max}` }

  return { text }
}

// Counters of issued child numbers, keyed by parent id ('' is the top level).
export const toCounters = (plan: Plan): Map<string, number> => {
  const counters = new Map<string, number>()
  for (const c of plan.issued) counters.set(c.parent, c.last)
  // Nodes that exist always count, in case `issued` was never written for them.
  for (const n of plan.nodes) {
    const key = n.parentId ?? ''
    const last = Number(n.id.split('.').pop())
    if (!Number.isNaN(last) && last > (counters.get(key) ?? 0)) counters.set(key, last)
  }

  return counters
}

export const fromCounters = (counters: Map<string, number>): Plan['issued'] =>
  [...counters.entries()].map(([parent, last]) => ({ parent, last }))

// Flattens nested input under `parentId`, issuing ids from `counters` (never an id in `taken`) and
// orders from `orders`. `depth` is the depth of the nodes being created. Returns the new nodes or an error.
type FlattenCtx = { counters: Map<string, number>; orders: Map<string, number>; taken: Set<string>; now: number; actor: PlanActor }

const optionalText = (label: string, raw: string | undefined, max: number, multiline: boolean): { text?: string } | { error: string } => {
  if (raw === undefined) return {}
  const t = checkText(label, raw, max, true, multiline)
  if ('error' in t) return t

  return t.text === '' ? {} : { text: t.text }
}

const flatten = (
  input: readonly PlanInputNode[],
  parentId: string | null,
  depth: number,
  ctx: FlattenCtx,
): { nodes: PlanNode[] } | { error: string } => {
  if (depth > MAX_DEPTH) return { error: `the tree is deeper than ${MAX_DEPTH} levels` }
  const out: PlanNode[] = []
  for (const item of input) {
    const title = checkText('node title', item.title, MAX_TITLE, false)
    if ('error' in title) return title
    const key = parentId ?? ''
    let last = ctx.counters.get(key) ?? 0
    let id: string
    do {
      last += 1
      id = parentId === null ? `${last}` : `${parentId}.${last}`
    } while (ctx.taken.has(id))
    ctx.counters.set(key, last)
    ctx.taken.add(id)
    const order = (ctx.orders.get(key) ?? 0) + 1
    ctx.orders.set(key, order)
    const node: PlanNode = { id, parentId, title: title.text, status: 'pending', source: 'plan', order, updatedAt: ctx.now }
    if (ctx.actor === 'user') node.editedBy = 'user'
    if (item.activeForm !== undefined) {
      const form = checkText('activeForm', item.activeForm, MAX_TITLE, true)
      if ('error' in form) return form
      if (form.text !== '') node.activeForm = form.text
    }
    const detail = optionalText('detail', item.detail, MAX_DETAIL, true)
    if ('error' in detail) return detail
    if (detail.text !== undefined) node.detail = detail.text
    const doneWhen = optionalText('doneWhen', item.doneWhen, MAX_DONE_WHEN, false)
    if ('error' in doneWhen) return doneWhen
    if (doneWhen.text !== undefined) node.doneWhen = doneWhen.text
    if (item.owner !== undefined) {
      if (!OWNERS.includes(item.owner)) return { error: `unknown owner "${clean(String(item.owner))}"; use ${OWNERS.join(', ')}` }
      if (item.owner !== 'claude') node.owner = item.owner
    }
    const hasKids = item.children !== undefined && item.children.length > 0
    if (item.parallel === true) {
      if (!hasKids) return { error: `"${node.title}" has "parallel": true but no children; parallel only applies to a parent` }
      node.parallel = true
    }
    out.push(node)
    if (item.children !== undefined && item.children.length > 0) {
      const kids = flatten(item.children, id, depth + 1, ctx)
      if ('error' in kids) return kids
      out.push(...kids.nodes)
    }
  }

  return { nodes: out }
}

// Parents' stored status is derived from their children after every op; leaves are set
// directly. Rules, per parent from the bottom up:
//   any child in_progress                  -> in_progress
//   any child blocked (none in_progress)   -> blocked
//   every child completed or skipped       -> completed
//   some child completed or skipped        -> in_progress (work has started)
//   otherwise                              -> pending
// A parent whose status changes gets updatedAt = now.
export const rollup = (plan: Plan, now: number): Plan => {
  const nodes = plan.nodes.map(n => ({ ...n }))
  const byId = new Map(nodes.map(n => [n.id, n]))
  const parents = nodes.filter(n => !isLeaf(nodes, n.id)).sort((a, b) => depthIn(nodes, b.id) - depthIn(nodes, a.id))
  for (const parent of parents) {
    const kids = childrenOf(nodes, parent.id).map(k => byId.get(k.id)?.status ?? k.status)
    let status: PlanStatus
    if (kids.includes('in_progress')) status = 'in_progress'
    else if (kids.includes('blocked')) status = 'blocked'
    else if (kids.every(s => s === 'completed' || s === 'skipped')) status = 'completed'
    else if (kids.some(s => s === 'completed' || s === 'skipped')) status = 'in_progress'
    else status = 'pending'
    if (parent.status !== status) {
      parent.status = status
      parent.updatedAt = now
    }
  }

  return { ...plan, nodes }
}

// Wraps an op so a bad input shape can never throw out of the hook.
const safe = (op: () => PlanResult): PlanResult => {
  try {
    return op()
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'invalid plan input' }
  }
}

export const userOwnerLocked = (id: string): string =>
  `Step ${id} is owned by the user, so its owner cannot be changed. Only the user can hand it back.`

// The error for a status update on a group: names the leaves under it and says nothing was applied.
const hasSubSteps = (nodes: readonly PlanNode[], id: string): string => {
  const kids = childrenOf(nodes, id).map(k => (k.owner === undefined || k.owner === 'claude' ? k.id : `${k.id} owner ${k.owner}`))

  return `"${id}" has sub-steps (${kids.join(', ')}), so its status comes from them; update a leaf. Nothing in this update was applied.`
}

export const userOwned = (id: string): string =>
  `Step ${id} is owned by the user. They mark it done in the workflow builder; wait for them or ask them.`

export const USER_EDITED_TEXT =
  'The user has edited this plan in the workflow builder. Use add, update, remove or move instead of set.'

// True once the user has put anything of their own in the plan: an edit, or a step they own.
export const hasUserWork = (plan: Plan): boolean =>
  plan.userEdited === true || plan.nodes.some(n => n.owner === 'user' || n.editedBy === 'user')

// Replaces the source:'plan' nodes with `input`. Nodes from TodoWrite or Task* (other sources)
// stay. Issued ids are never reused, so new ids continue after every id the plan has handed out.
// Claude cannot replace a plan the user has worked in (see hasUserWork).
export const setPlan = (prev: Plan, title: string, input: readonly PlanInputNode[], now: number, actor: PlanActor = 'claude'): PlanResult =>
  safe(() => {
    const t = checkText('plan title', title, MAX_TITLE, false)
    if ('error' in t) return t
    if (input.length === 0) return { error: 'the plan has no nodes' }
    if (actor === 'claude' && hasUserWork(prev)) return { error: USER_EDITED_TEXT }
    const kept = prev.nodes.filter(n => n.source !== 'plan')
    // Issued counters carry over, so an id the plan used before is never handed out again.
    const counters = toCounters(prev)
    const made = flatten(input, null, 1, { counters, orders: orderCounters(kept), taken: new Set(kept.map(n => n.id)), now, actor })
    if ('error' in made) return made
    const nodes = [...kept, ...made.nodes]
    if (nodes.length > MAX_NODES) return { error: `the plan would have ${nodes.length} nodes, the limit is ${MAX_NODES}` }

    // `structureRev` is the revision this replacement becomes (commit adds one), so a user batch written
    // against an older revision can be told apart.
    return { plan: rollup({ ...prev, title: t.text, nodes: sortNodes(nodes), issued: fromCounters(counters), structureRev: (prev.rev ?? 0) + 1 }, now) }
  })

const withoutOwnWork = (n: PlanNode): PlanNode => {
  const rest = { ...n }
  delete rest.detail
  delete rest.doneWhen
  delete rest.owner
  delete rest.activeForm
  delete rest.note

  return rest
}

// When a leaf that carries its own work (a how, a done-when, or any status but pending) gets its first
// child, its work moves into a new first child so the group's derived status cannot hide it. The new
// child takes the title, activeForm, detail, doneWhen, owner, note and status; the parent keeps its title
// as the header. `before` is the plan before the change, `nodes` the list that already holds the new children.
const splitLeaf = (
  before: readonly PlanNode[],
  nodes: PlanNode[],
  parentId: string | null,
  counters: Map<string, number>,
  now: number,
): { nodes: PlanNode[]; note?: string } => {
  const parent = parentId === null ? undefined : before.find(n => n.id === parentId)
  if (parent === undefined || !isLeaf(before, parent.id)) return { nodes }
  if (parent.detail === undefined && parent.doneWhen === undefined && parent.status === 'pending') return { nodes }
  let last = counters.get(parent.id) ?? 0
  let id: string
  do {
    last += 1
    id = `${parent.id}.${last}`
  } while (nodes.some(n => n.id === id))
  counters.set(parent.id, last)
  const child: PlanNode = { id, parentId: parent.id, title: parent.title, status: parent.status, source: 'plan', order: 0, updatedAt: now }
  if (parent.activeForm !== undefined) child.activeForm = parent.activeForm
  if (parent.detail !== undefined) child.detail = parent.detail
  if (parent.doneWhen !== undefined) child.doneWhen = parent.doneWhen
  if (parent.owner !== undefined) child.owner = parent.owner
  if (parent.note !== undefined) child.note = parent.note
  if (parent.editedBy !== undefined) child.editedBy = parent.editedBy

  return {
    nodes: [...nodes.map(n => (n.id === parent.id ? withoutOwnWork({ ...n, updatedAt: now }) : n)), child],
    note: `${parent.id}'s own work moved to ${id}, its first sub-step; ${parent.id} is now a group whose status comes from its sub-steps.`,
  }
}

// Appends nodes under `parentId` (top level when null), or at `index` among its children when given.
// A new id is one more than both the highest existing sibling and any id ever issued under that
// parent, so a removed id is not reused.
export const addNodes = (
  prev: Plan,
  parentId: string | null,
  input: readonly PlanInputNode[],
  now: number,
  actor: PlanActor = 'claude',
  index?: number,
): PlanResult =>
  safe(() => {
    if (input.length === 0) return { error: 'no nodes to add' }
    if (parentId !== null && !prev.nodes.some(n => n.id === parentId)) {
      return { error: `unknown parent "${clean(String(parentId))}"; ${validIds(prev)}` }
    }
    if (parentId !== null && depthIn(prev.nodes, parentId) >= MAX_DEPTH) {
      return { error: `"${clean(parentId)}" is already at depth ${MAX_DEPTH}; add under a shallower node` }
    }
    const counters = toCounters(prev)
    const ctx: FlattenCtx = { counters, orders: orderCounters(prev.nodes), taken: new Set(prev.nodes.map(n => n.id)), now, actor }
    const made = flatten(input, parentId, parentId === null ? 1 : depthIn(prev.nodes, parentId) + 1, ctx)
    if ('error' in made) return made
    const split = splitLeaf(prev.nodes, [...prev.nodes, ...made.nodes], parentId, counters, now)
    let nodes = split.nodes
    if (nodes.length > MAX_NODES) return { error: `the plan would have ${nodes.length} nodes, the limit is ${MAX_NODES}` }
    if (index !== undefined) {
      nodes = placeAmong(nodes, parentId, made.nodes.filter(n => n.parentId === parentId).map(n => n.id), index)
    }
    if (split.note !== undefined) nodes = placeAmong(nodes, parentId, [nodes[nodes.length - 1]?.id ?? ''], 0)

    return { plan: rollup({ ...prev, nodes: sortNodes(nodes), issued: fromCounters(counters) }, now), ...(split.note !== undefined ? { notes: [split.note] } : {}) }
  })

// Batch patch: all updates apply or none. Status can only be set on a leaf (a parent's status
// is derived). `note: ''` clears the note; `detail: ''` and `doneWhen: ''` clear theirs. Claude
// (the default actor) cannot change the status of a step the user owns, and is held to the
// concurrency rule; the user may set any status on a leaf.
export const updateNodes = (prev: Plan, updates: readonly NodeUpdate[], now: number, actor: PlanActor = 'claude'): PlanResult =>
  safe(() => {
    if (updates.length === 0) return { error: 'no updates given' }
    const nodes = prev.nodes.map(n => ({ ...n }))
    for (const u of updates) {
      const node = nodes.find(n => n.id === u.id)
      if (node === undefined) return { error: `unknown id "${clean(String(u.id))}"; ${validIds(prev)}` }
      // Ownership is judged on the plan as it was before this call, so an owner flip earlier in the same
      // batch cannot unlock a later status change.
      const was = prev.nodes.find(n => n.id === u.id)
      if (u.status !== undefined) {
        if (!STATUSES.includes(u.status)) return { error: `unknown status "${clean(String(u.status))}"; use ${STATUSES.join(', ')}` }
        if (!isLeaf(nodes, node.id)) return { error: hasSubSteps(nodes, node.id) }
        if (actor === 'claude' && was?.owner === 'user' && node.status !== u.status) return { error: userOwned(node.id) }
        node.status = u.status
      }
      if (u.title !== undefined) {
        const t = checkText('node title', u.title, MAX_TITLE, false)
        if ('error' in t) return t
        node.title = t.text
      }
      if (u.note !== undefined) {
        const n = checkText('note', u.note, MAX_NOTE, true)
        if ('error' in n) return n
        if (n.text === '') delete node.note
        else node.note = n.text
      }
      if (u.detail !== undefined) {
        const d = checkText('detail', u.detail, MAX_DETAIL, true, true)
        if ('error' in d) return d
        if (d.text === '') delete node.detail
        else node.detail = d.text
      }
      if (u.doneWhen !== undefined) {
        const d = checkText('doneWhen', u.doneWhen, MAX_DONE_WHEN, true)
        if ('error' in d) return d
        if (d.text === '') delete node.doneWhen
        else node.doneWhen = d.text
      }
      if (u.owner !== undefined) {
        if (!OWNERS.includes(u.owner)) return { error: `unknown owner "${clean(String(u.owner))}"; use ${OWNERS.join(', ')}` }
        if (actor === 'claude' && was?.owner === 'user' && u.owner !== 'user') return { error: userOwnerLocked(node.id) }
        if (u.owner === 'claude') delete node.owner
        else node.owner = u.owner
      }
      if (u.parallel !== undefined) {
        if (u.parallel && isLeaf(nodes, node.id)) return { error: `"${node.id}" has no children, so "parallel": true does not apply; set it on a parent` }
        if (u.parallel) node.parallel = true
        else delete node.parallel
      }
      node.updatedAt = now
      if (actor === 'user') node.editedBy = 'user'
      else if (node.editedBy === 'user') node.editedBy = 'claude'
    }
    const next = rollup({ ...prev, nodes }, now)
    // Clearing parallel can strand concurrent leaves, so it is checked too. The user may arrange
    // work as they like, so only Claude's changes are held to the rule.
    if (actor === 'claude' && updates.some(u => u.status === 'in_progress' || u.parallel === false)) {
      const conflict = validateConcurrency(next)
      if (conflict !== null) return { error: conflict }
    }

    return { plan: next }
  })

const withoutParallel = (n: PlanNode): PlanNode => {
  const rest = { ...n }
  delete rest.parallel

  return rest
}

// A parent left without children becomes a leaf: its derived status is stale, so restart it.
const resetEmptiedParent = (nodes: PlanNode[], parent: string | null, now: number): PlanNode[] =>
  parent !== null && isLeaf(nodes, parent)
    ? nodes.map(n => (n.id === parent ? withoutParallel({ ...n, status: 'pending', updatedAt: now }) : n))
    : nodes

// Drops a node and its subtree. Ids already issued stay recorded, so they are never reused.
export const removeNode = (prev: Plan, id: string, now: number, actor: PlanActor = 'claude'): PlanResult =>
  safe(() => {
    const target = prev.nodes.find(n => n.id === id)
    if (target === undefined) return { error: `unknown id "${clean(String(id))}"; ${validIds(prev)}` }
    const gone = descendantIds(prev.nodes, id)
    gone.add(id)
    if (actor === 'claude') {
      const mine = prev.nodes.find(n => gone.has(n.id) && n.owner === 'user')
      if (mine !== undefined) return { error: `Step ${mine.id} is owned by the user, so Claude cannot remove it. Ask them to remove it in the workflow builder.` }
    }
    const nodes = prev.nodes.filter(n => !gone.has(n.id))
    // Counters of the removed subtree go with it: its parent ids are never issued again.
    const issued = prev.issued.filter(c => !gone.has(c.parent))

    return { plan: rollup({ ...prev, nodes: resetEmptiedParent(nodes, target.parentId, now), issued }, now) }
  })

// Moves a node with its subtree under `parentId` (null: top level) at `index` among its new siblings.
// Ids are kept. Rejects a move into the node's own subtree and one that makes the tree deeper than
// MAX_DEPTH.
export const moveNode = (prev: Plan, id: string, parentId: string | null, index: number, now: number, actor: PlanActor = 'claude'): PlanResult =>
  safe(() => {
    const node = prev.nodes.find(n => n.id === id)
    if (node === undefined) return { error: `unknown id "${clean(String(id))}"; ${validIds(prev)}` }
    if (parentId !== null && !prev.nodes.some(n => n.id === parentId)) {
      return { error: `unknown parent "${clean(String(parentId))}"; ${validIds(prev)}` }
    }
    if (parentId === id || (parentId !== null && descendantIds(prev.nodes, id).has(parentId))) {
      return { error: `cannot move "${id}" under "${parentId}": that is inside the step being moved` }
    }
    const depth = (parentId === null ? 0 : depthIn(prev.nodes, parentId)) + heightOf(prev.nodes, id)
    if (depth > MAX_DEPTH) return { error: `moving "${id}" there makes the tree ${depth} levels deep, the limit is ${MAX_DEPTH}` }
    if (!Number.isFinite(index)) return { error: 'index must be a number' }
    const oldParent = node.parentId
    const counters = toCounters(prev)
    let nodes = prev.nodes.map(n => (n.id === id ? { ...n, parentId, updatedAt: now, ...(actor === 'user' ? { editedBy: 'user' as const } : n.editedBy === 'user' ? { editedBy: 'claude' as const } : {}) } : n))
    nodes = placeAmong(nodes, parentId, [id], index)
    const split = oldParent === parentId ? { nodes } : splitLeaf(prev.nodes, nodes, parentId, counters, now)
    nodes = split.nodes
    if (split.note !== undefined) nodes = placeAmong(nodes, parentId, [nodes[nodes.length - 1]?.id ?? ''], 0)
    if (oldParent !== parentId) nodes = resetEmptiedParent(nodes, oldParent, now)

    return {
      plan: rollup({ ...prev, nodes: sortNodes(nodes), ...(split.note !== undefined ? { issued: fromCounters(counters) } : {}) }, now),
      ...(split.note !== undefined ? { notes: [split.note] } : {}),
    }
  })

// Counts leaves. Skipped leaves count as done (finished), so a plan with a skipped step can
// still reach 100%.
export const progress = (plan: Plan): { done: number; total: number } => {
  const all = leaves(plan)

  return { done: all.filter(n => n.status === 'completed' || n.status === 'skipped').length, total: all.length }
}

// The node Claude is working on: the first in_progress leaf in tree order, else the first
// pending leaf, else null.
export const currentNode = (plan: Plan): PlanNode | null => {
  const all = leaves(plan)

  return all.find(n => n.status === 'in_progress') ?? all.find(n => n.status === 'pending') ?? null
}

// True while any leaf is pending, in_progress or blocked (blocked work is still open).
export const activeLeaves = (plan: Plan): PlanNode[] => leaves(plan).filter(n => n.status === 'in_progress')

const ancestorsOf = (plan: Plan, id: string): string[] => {
  const byId = new Map(plan.nodes.map(n => [n.id, n]))
  const out: string[] = []
  let parent = byId.get(id)?.parentId ?? null
  while (parent !== null) {
    out.push(parent)
    parent = byId.get(parent)?.parentId ?? null
  }

  return out
}

// Concurrency rule: two in_progress leaves may coexist only when their lowest common ancestor is
// itself a node with parallel: true. Leaves with no common ancestor (two top-level branches) have
// none, so they are never allowed together. A parallel group nested in a sequential parent therefore
// does not allow a leaf outside the group to run alongside it, and two leaves inside one sequential
// child of a parallel node are rejected (the lowest common ancestor is that sequential child).
export const validateConcurrency = (plan: Plan): string | null => {
  const active = activeLeaves(plan)
  const byId = new Map(plan.nodes.map(n => [n.id, n]))
  for (const [i, a] of active.entries()) {
    const aUp = ancestorsOf(plan, a.id)
    for (const b of active.slice(i + 1)) {
      const common = ancestorsOf(plan, b.id).find(id => aUp.includes(id)) ?? null
      if (common !== null && byId.get(common)?.parallel === true) continue
      const where = common === null ? 'the top level' : `"${common}"`

      return `"${a.id}" and "${b.id}" cannot both be in_progress: their closest shared parent is ${where}, which is not parallel. Put them under a parent with "parallel": true, or finish one first`
    }
  }

  return null
}

export const hasUnfinished = (plan: Plan): boolean =>
  leaves(plan).some(n => n.status === 'pending' || n.status === 'in_progress' || n.status === 'blocked')
