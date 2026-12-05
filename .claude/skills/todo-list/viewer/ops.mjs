// Pure plan-edit logic for the builder page: apply user ops to a plan (for optimistic display), build
// the inverse of an op (undo), and compute indent / outdent moves. No DOM, no network.
//
// A plan here is { title, nodes, rev?, approval? }; a node is { id, parentId, title, status, order?, ... }.
// Sibling order is the explicit `order` number. A move's `index` is the final position among the new
// siblings once the moved node has been taken out of its old place.

export const MAX_DEPTH = 3
export const NEW_STEP_TITLE = 'New step'
const PATCH_KEYS = ['title', 'detail', 'doneWhen', 'owner', 'status', 'note', 'parallel']
const TEXT_KEYS = ['detail', 'doneWhen', 'note']

const parentOf = node => node.parentId ?? null
const orderKey = (node, at) => (Number.isFinite(node.order) ? node.order : at)

// The children of `parentId` (null = top level) in display order.
export const sortedKids = (nodes, parentId) =>
  nodes
    .map((node, at) => ({ node, at }))
    .filter(({ node }) => parentOf(node) === parentId)
    .sort((a, b) => orderKey(a.node, a.at) - orderKey(b.node, b.at) || a.at - b.at)
    .map(({ node }) => node)

// The same nodes with `order` rewritten to 0..n-1 inside each sibling group.
export const withOrder = nodes => {
  const placed = new Map()
  for (const parent of new Set(nodes.map(parentOf))) sortedKids(nodes, parent).forEach((node, at) => placed.set(node.id, at))

  return nodes.map(node => ({ ...node, order: placed.get(node.id) }))
}

const byIdOf = nodes => new Map(nodes.map(node => [node.id, node]))

export const descendantIds = (nodes, id) => {
  const found = new Set()
  const walk = parent => {
    for (const node of nodes) {
      if (parentOf(node) === parent && !found.has(node.id)) {
        found.add(node.id)
        walk(node.id)
      }
    }
  }
  walk(id)

  return found
}

// Levels from the top: a root is depth 1.
export const depthOf = (nodes, id) => {
  const byId = byIdOf(nodes)
  let depth = 0
  let cursor = byId.get(id)
  while (cursor !== undefined && depth <= nodes.length) {
    depth += 1
    cursor = cursor.parentId === null || cursor.parentId === undefined ? undefined : byId.get(cursor.parentId)
  }

  return depth
}

// Levels of the subtree under `id`, the node itself included (a leaf is 1).
export const heightOf = (nodes, id) => {
  const kids = nodes.filter(node => parentOf(node) === id)

  return 1 + Math.max(0, ...kids.map(kid => heightOf(nodes, kid.id)))
}

export const positionOf = (nodes, id) => {
  const node = nodes.find(item => item.id === id)
  if (node === undefined) return null
  const parent = parentOf(node)

  return { parent, index: sortedKids(nodes, parent).findIndex(item => item.id === id) }
}

// ---- ids for optimistic adds

export const idSource = (ids, make) => {
  let next = 0

  return () => {
    if (next >= ids.length) ids.push(make())

    return ids[next++]
  }
}

// ---- apply

const specToNode = (spec, id, parentId) => ({
  id,
  parentId,
  title: String(spec.title),
  status: 'pending',
  owner: spec.owner ?? 'claude',
  editedBy: 'user',
  ...(typeof spec.detail === 'string' && spec.detail !== '' ? { detail: spec.detail } : {}),
  ...(typeof spec.doneWhen === 'string' && spec.doneWhen !== '' ? { doneWhen: spec.doneWhen } : {}),
  ...(spec.parallel === true ? { parallel: true } : {}),
})

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))

const applyAdd = (nodes, op, newId, created) => {
  const parent = op.parent ?? null
  if (parent !== null && !nodes.some(node => node.id === parent)) throw new Error('unknown parent')
  if (parent !== null && depthOf(nodes, parent) + 1 > MAX_DEPTH) throw new Error('too deep')
  const insert = (list, parentId, index, spec) => {
    const id = newId()
    created.push({ id, parentId, title: String(spec.title) })
    const at = clamp(Number.isInteger(index) ? index : Infinity, 0, sortedKids(list, parentId).length)
    let next = withOrder([...list, { ...specToNode(spec, id, parentId), order: at - 0.5 }])
    for (const child of Array.isArray(spec.children) ? spec.children : []) next = insert(next, id, undefined, child)

    return next
  }

  return insert(nodes, parent, op.index, op.node)
}

const applyMove = (nodes, op) => {
  const node = nodes.find(item => item.id === op.id)
  const parent = op.parent ?? null
  if (node === undefined) throw new Error('unknown step')
  if (parent !== null && (parent === op.id || descendantIds(nodes, op.id).has(parent) || !nodes.some(item => item.id === parent))) {
    throw new Error('bad parent')
  }
  const rest = withOrder(nodes.filter(item => item.id !== op.id))
  const subtree = nodes.filter(item => item.id === op.id || descendantIds(nodes, op.id).has(item.id))
  if ((parent === null ? 0 : depthOf(rest, parent)) + heightOf(subtree, op.id) > MAX_DEPTH) throw new Error('too deep')
  const at = clamp(Number.isInteger(op.index) ? op.index : Infinity, 0, sortedKids(rest, parent).length)
  const sibs = sortedKids(rest, parent)
  const order = at === 0 ? -0.5 : (sibs[at - 1]?.order ?? 0) + 0.5

  return withOrder([...rest, { ...node, parentId: parent, order, editedBy: 'user' }])
}

const applyUpdate = (nodes, op) => {
  if (!nodes.some(node => node.id === op.id)) throw new Error('unknown step')
  const patch = op.patch ?? {}

  return nodes.map(node => {
    if (node.id !== op.id) return node
    const next = { ...node, editedBy: 'user' }
    for (const key of PATCH_KEYS) {
      if (!(key in patch)) continue
      const value = patch[key]
      if (TEXT_KEYS.includes(key) && value === '') delete next[key]
      else if (key === 'parallel' && value !== true) delete next.parallel
      else next[key] = value
    }

    return next
  })
}

// Applies ops in order on a copy of `plan`. An op that cannot apply (a step that is gone) is skipped
// and counted in `failed`. `created` lists the steps the adds made, with the ids `newId` gave them.
export const applyOps = (plan, ops, newId) => {
  let nodes = withOrder(plan.nodes)
  let title = plan.title
  let approval = plan.approval
  const created = []
  let failed = 0
  for (const op of ops) {
    try {
      if (op.op === 'add') nodes = applyAdd(nodes, op, newId, created)
      else if (op.op === 'update') nodes = applyUpdate(nodes, op)
      else if (op.op === 'remove') {
        if (!nodes.some(node => node.id === op.id)) throw new Error('unknown step')
        const gone = descendantIds(nodes, op.id)
        gone.add(op.id)
        nodes = withOrder(nodes.filter(node => !gone.has(node.id)))
      } else if (op.op === 'move') nodes = applyMove(nodes, op)
      else if (op.op === 'setTitle') title = String(op.title)
      else if (op.op === 'approve') approval = { state: 'approved', approvedRev: op.rev, approvedAt: 0 }
    } catch {
      failed += 1
    }
  }

  return { plan: { ...plan, title, nodes, ...(approval === undefined ? {} : { approval }) }, created, failed }
}

// ---- inverse

export const specOf = (nodes, id) => {
  const node = nodes.find(item => item.id === id)
  const kids = sortedKids(nodes, id).map(kid => specOf(nodes, kid.id))

  return {
    title: node.title,
    ...(node.detail ? { detail: node.detail } : {}),
    ...(node.doneWhen ? { doneWhen: node.doneWhen } : {}),
    ...(node.owner && node.owner !== 'claude' ? { owner: node.owner } : {}),
    ...(node.parallel === true ? { parallel: true } : {}),
    ...(kids.length > 0 ? { children: kids } : {}),
  }
}

const priorValue = (node, key) => {
  if (key === 'owner') return node.owner ?? 'claude'
  if (key === 'parallel') return node.parallel === true
  if (TEXT_KEYS.includes(key)) return node[key] ?? ''

  return node[key]
}

// The ops that undo `op`, given the plan before it (null when it cannot be undone: approve, message,
// or a step that does not exist). `created` is what the add made, from applyOps.
const inverseOne = (plan, op, created) => {
  const nodes = withOrder(plan.nodes)
  if (op.op === 'add') return created.length === 0 ? null : [{ op: 'remove', id: created[0].id }]
  if (op.op === 'setTitle') return [{ op: 'setTitle', title: plan.title }]
  if (op.op !== 'update' && op.op !== 'remove' && op.op !== 'move') return null
  const node = nodes.find(item => item.id === op.id)
  if (node === undefined) return null
  if (op.op === 'update') {
    const keys = PATCH_KEYS.filter(key => key in (op.patch ?? {}))

    return [{ op: 'update', id: op.id, patch: Object.fromEntries(keys.map(key => [key, priorValue(node, key)])) }]
  }
  const at = positionOf(nodes, op.id)
  if (op.op === 'move') return [{ op: 'move', id: op.id, parent: at.parent, index: at.index }]

  return [{ op: 'add', parent: at.parent, index: at.index, node: specOf(nodes, op.id) }]
}

// The ops that undo a whole batch, in the order to post them, or null when any op cannot be undone.
// `newId` must be the source the forward ops use, so an add's removal names the same temporary id.
export const inverseBatch = (plan, ops, newId) => {
  let current = plan
  const parts = []
  for (const op of ops) {
    const after = applyOps(current, [op], newId)
    const inverse = inverseOne(current, op, after.created)
    if (inverse === null || after.failed > 0) return null
    parts.unshift(inverse)
    current = after.plan
  }

  return parts.flat()
}

// ---- builders the page uses

export const addAfterOp = (plan, id) => {
  const at = positionOf(plan.nodes, id)

  return at === null ? null : { op: 'add', parent: at.parent, index: at.index + 1, node: { title: NEW_STEP_TITLE } }
}

export const addChildOp = (plan, id) => {
  if (!plan.nodes.some(node => node.id === id) || depthOf(plan.nodes, id) + 1 > MAX_DEPTH) return null

  return { op: 'add', parent: id, index: sortedKids(plan.nodes, id).length, node: { title: NEW_STEP_TITLE } }
}

export const firstStepOp = () => ({ op: 'add', parent: null, node: { title: NEW_STEP_TITLE } })

// Tab: under the previous sibling, as its last child. Null when there is none or it would go too deep.
export const indentOp = (plan, id) => {
  const at = positionOf(plan.nodes, id)
  if (at === null || at.index <= 0) return null
  const previous = sortedKids(plan.nodes, at.parent)[at.index - 1]
  const subtree = plan.nodes.filter(node => node.id === id || descendantIds(plan.nodes, id).has(node.id))
  if (depthOf(plan.nodes, previous.id) + heightOf(subtree, id) > MAX_DEPTH) return null

  return { op: 'move', id, parent: previous.id, index: sortedKids(plan.nodes, previous.id).length }
}

// Shift+Tab: next to its parent, right after it. Null for a top-level step.
export const outdentOp = (plan, id) => {
  const node = plan.nodes.find(item => item.id === id)
  if (node === undefined || parentOf(node) === null) return null
  const parent = plan.nodes.find(item => item.id === node.parentId)
  if (parent === undefined) return null
  const grand = parentOf(parent)

  return { op: 'move', id, parent: grand, index: positionOf(plan.nodes, parent.id).index + 1 }
}

// The move for dropping `id` into slot `slot` (a gap between siblings, counted before the dragged step
// is taken out) of `parent`. Null when it would not change anything or breaks the tree.
export const dropOp = (plan, id, parent, slot) => {
  const from = positionOf(plan.nodes, id)
  if (from === null) return null
  if (parent !== null && (parent === id || descendantIds(plan.nodes, id).has(parent))) return null
  const index = from.parent === parent && slot > from.index ? slot - 1 : slot
  if (from.parent === parent && index === from.index) return null
  const subtree = plan.nodes.filter(node => node.id === id || descendantIds(plan.nodes, id).has(node.id))
  if ((parent === null ? 0 : depthOf(plan.nodes, parent)) + heightOf(subtree, id) > MAX_DEPTH) return null

  return { op: 'move', id, parent, index }
}

// ---- reconcile

// After the server has applied adds, finds the real id of each step the page made under a temporary id.
// `before` is the ids known when the batch was posted. Returns [[temporaryId, realId], ...].
export const matchCreated = (before, afterNodes, expected, known = new Map()) => {
  const claimed = new Set()
  const found = []
  for (const item of expected) {
    const parent = item.parentId === null ? null : (known.get(item.parentId) ?? found.find(([tmp]) => tmp === item.parentId)?.[1] ?? item.parentId)
    // Same-titled new siblings are told apart by `rank` (their place among the batch's new siblings
    // with that title), never by which one the list happens to hold first.
    const fresh = sortedKids(afterNodes, parent).filter(node => !before.has(node.id) && node.title === item.title)
    const ranked = Number.isInteger(item.rank) ? fresh[item.rank] : undefined
    const hit = ranked !== undefined && !claimed.has(ranked.id) ? ranked : fresh.find(node => !claimed.has(node.id))
    if (hit !== undefined) {
      claimed.add(hit.id)
      found.push([item.id, hit.id])
    }
  }

  return found
}

// Adds `rank` to each created step: its place, in display order, among the batch's created steps that
// share its parent and title. `plan` is the plan after the batch.
export const rankCreated = (plan, created) => {
  const madeIds = new Set(created.map(item => item.id))

  return created.map(item => ({
    ...item,
    rank: sortedKids(plan.nodes, item.parentId).filter(node => madeIds.has(node.id) && node.title === item.title).findIndex(node => node.id === item.id),
  }))
}

// ---- undoing a remove

// What each remove in `ops` takes out of `plan`: one group per remove, the step then its subtree in
// display order, each as { oldId, parentId, title, position } (position = place among its siblings).
// Taken before the batch is applied, because afterwards the steps are gone from the plan.
export const removedGroups = (plan, ops) => {
  let current = plan
  const groups = []
  let spare = 0
  for (const op of ops) {
    const root = op.op === 'remove' ? current.nodes.find(node => node.id === op.id) : undefined
    if (root !== undefined) {
      const walk = node => [
        { oldId: node.id, parentId: parentOf(node), title: node.title, position: positionOf(current.nodes, node.id).index },
        ...sortedKids(current.nodes, node.id).flatMap(walk),
      ]
      groups.push(walk(root))
    }
    current = applyOps(current, [op], () => `~spare${spare++}`).plan
  }

  return groups
}

// Pairs each removed step with the step the undo adds back for it: [{ oldId, tmpId }]. The undo is the
// inverse batch, which re-adds the removes last-to-first, each as a step followed by its subtree in
// display order; `created` is what applying it made. Matching is by place in that sequence, so steps that
// share a title stay apart. Empty when the two do not line up (nothing is guessed).
export const restorePairs = (groups, created) => {
  const ordered = [...groups].reverse().flat()
  if (ordered.length !== created.length || ordered.some((node, at) => node.title !== created[at].title)) return []

  return ordered.map((node, at) => ({ oldId: node.oldId, tmpId: created[at].id }))
}

// Ops with step ids (id, parent) swapped through `map` (old id to new id).
export const remapOps = (ops, map) => {
  const swap = value => (typeof value === 'string' && map.has(value) ? map.get(value) : value)

  return ops.map(op => ({
    ...op,
    ...(op.id === undefined ? {} : { id: swap(op.id) }),
    ...(op.parent === undefined ? {} : { parent: swap(op.parent) }),
  }))
}

export const insertAtOp = (plan, parentId, slot) => {
  if (parentId !== null && (!plan.nodes.some(node => node.id === parentId) || depthOf(plan.nodes, parentId) + 1 > MAX_DEPTH)) return null

  return { op: 'add', parent: parentId, index: slot, node: { title: NEW_STEP_TITLE } }
}

// The selected ids that have no selected ancestor, in plan order: removing a child of a removed parent loses undo.
export const topmostIds = (nodes, ids) => {
  const wanted = new Set(ids)
  const found = []
  const walk = parent => {
    for (const kid of sortedKids(nodes, parent)) {
      if (wanted.has(kid.id)) found.push(kid.id)
      else walk(kid.id)
    }
  }
  walk(null)

  return found
}

// The same limits the mod enforces (plan.ts MAX_NODES, edits.ts MAX_OPS): a batch past them is
// rejected whole, so the page refuses it before showing steps that would vanish.
export const MAX_NODES = 60
export const MAX_OPS = 50
export const fitsLimits = (plan, ops) =>
  ops.length <= MAX_OPS && plan.nodes.length + ops.reduce((total, op) => total + (op.op === 'add' ? specCount(op.node) : 0), 0) <= MAX_NODES

export const specCount = spec => 1 + (spec.children ?? []).reduce((total, child) => total + specCount(child), 0)
const specHeight = spec => 1 + Math.max(0, ...(spec.children ?? []).map(specHeight))

// One add per top-most step, right after its original; later siblings first so earlier indexes stay valid.
export const duplicateOps = (plan, ids) =>
  topmostIds(plan.nodes, ids)
    .map(id => ({ at: positionOf(plan.nodes, id), spec: specOf(plan.nodes, id) }))
    .reverse()
    .map(({ at, spec }) => ({ op: 'add', parent: at.parent, index: at.index + 1, node: spec }))

// Pastes after `afterId` (same parent), or at the top-level end; a spec that would pass MAX_DEPTH is skipped.
export const pasteOps = (plan, specs, afterId) => {
  const at = afterId === null || afterId === undefined ? null : positionOf(plan.nodes, afterId)
  const parent = at === null ? null : at.parent
  const room = MAX_DEPTH - (parent === null ? 0 : depthOf(plan.nodes, parent))

  return specs
    .filter(spec => specHeight(spec) <= room)
    .map((spec, n) => ({ op: 'add', parent, ...(at === null ? {} : { index: at.index + 1 + n }), node: spec }))
}
