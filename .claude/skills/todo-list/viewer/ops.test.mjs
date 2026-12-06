import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addAfterOp,
  addChildOp,
  applyOps,
  descendantIds,
  dropOp,
  duplicateOps,
  fitsLimits,
  MAX_NODES,
  MAX_OPS,
  insertAtOp,
  idSource,
  indentOp,
  inverseBatch,
  matchCreated,
  MAX_DEPTH,
  pasteOps,
  rankCreated,
  removedGroups,
  restorePairs,
  specCount,
  outdentOp,
  remapOps,
  sortedKids,
  topmostIds,
  withOrder,
} from './ops.mjs'

const node = (id, parentId, title, extra = {}) => ({ id, parentId, title, status: 'pending', ...extra })
const plan = () => ({
  title: 'Plan',
  rev: 4,
  nodes: withOrder([
    node('1', null, 'One', { detail: 'how one', owner: 'user' }),
    node('2', null, 'Two', { parallel: true }),
    node('2.1', '2', 'Two A'),
    node('2.2', '2', 'Two B', { doneWhen: 'B passes' }),
    node('3', null, 'Three'),
  ]),
})

const mk = prefix => {
  let n = 0

  return () => `${prefix}${n++}`
}

// A shape of the plan that ignores ids, order numbers and who edited last, so a re-added subtree
// (which gets new ids) compares equal to the original.
const shape = (p, parent = null) =>
  sortedKids(p.nodes, parent).map(n => ({
    title: n.title,
    detail: n.detail ?? '',
    doneWhen: n.doneWhen ?? '',
    owner: n.owner ?? 'claude',
    parallel: n.parallel === true,
    status: n.status,
    kids: shape(p, n.id),
  }))
// A factory of id sources over one shared list, so every source hands out the same temporary ids in order.
const idsFactory = () => {
  const list = []
  let n = 0

  return () => idSource(list, () => `tmp-${++n}`)
}
const ids = idsFactory()
const roundTrip = (ops, source = plan()) => {
  const fresh = idsFactory()
  const inverse = inverseBatch(source, ops, fresh())
  assert.notEqual(inverse, null)
  const forward = applyOps(source, ops, fresh())
  assert.equal(forward.failed, 0)
  const back = applyOps(forward.plan, inverse, ids())
  assert.equal(back.failed, 0)
  assert.deepEqual(shape(back.plan), shape(source))
  assert.equal(back.plan.title, source.title)

  return forward.plan
}

test('add: the inverse removes what the add made, at any position', () => {
  const after = roundTrip([{ op: 'add', parent: '2', index: 1, node: { title: 'Between', owner: 'both' } }])
  assert.deepEqual(sortedKids(after.nodes, '2').map(n => n.title), ['Two A', 'Between', 'Two B'])
  roundTrip([{ op: 'add', parent: null, node: { title: 'Last' } }])
})

test('remove: the inverse restores the step and its whole subtree in place', () => {
  const after = roundTrip([{ op: 'remove', id: '2' }])
  assert.deepEqual(after.nodes.map(n => n.id).sort(), ['1', '3'])
  roundTrip([{ op: 'remove', id: '2.1' }])
  roundTrip([{ op: 'remove', id: '1' }])
})

test('move: the inverse puts the step back (same parent forward, back, and across parents)', () => {
  roundTrip([{ op: 'move', id: '1', parent: null, index: 2 }])
  roundTrip([{ op: 'move', id: '3', parent: null, index: 0 }])
  const across = roundTrip([{ op: 'move', id: '3', parent: '2', index: 1 }])
  assert.deepEqual(sortedKids(across.nodes, '2').map(n => n.id), ['2.1', '3', '2.2'])
  roundTrip([{ op: 'move', id: '2.2', parent: null, index: 0 }])
})

test('update: the inverse restores the old value, and clears a field that was absent', () => {
  const after = roundTrip([{ op: 'update', id: '3', patch: { detail: 'new how', owner: 'both', status: 'completed', note: 'n', doneWhen: 'x' } }])
  assert.equal(after.nodes.find(n => n.id === '3').detail, 'new how')
  roundTrip([{ op: 'update', id: '2', patch: { parallel: false, title: 'Renamed' } }])
  roundTrip([{ op: 'update', id: '1', patch: { owner: 'claude', detail: '' } }])
})

test('setTitle, and a batch, undo in reverse order', () => {
  roundTrip([{ op: 'setTitle', title: 'Other' }])
  roundTrip([
    { op: 'update', id: '1', patch: { title: 'A' } },
    { op: 'move', id: '1', parent: '2', index: 0 },
    { op: 'remove', id: '3' },
  ])
})

test('approve and message cannot be undone', () => {
  assert.equal(inverseBatch(plan(), [{ op: 'approve', rev: 4 }], ids()), null)
  assert.equal(inverseBatch(plan(), [{ op: 'message', text: 'hi' }], ids()), null)
})

test('an op on a step that is gone is skipped, not thrown', () => {
  const result = applyOps(plan(), [{ op: 'remove', id: 'nope' }, { op: 'update', id: '1', patch: { title: 'ok' } }], ids())
  assert.equal(result.failed, 1)
  assert.equal(result.plan.nodes.find(n => n.id === '1').title, 'ok')
})

test('a move into its own subtree or past the depth limit is refused', () => {
  assert.equal(applyOps(plan(), [{ op: 'move', id: '2', parent: '2.1', index: 0 }], ids()).failed, 1)
  const deep = { title: 'd', nodes: withOrder([node('a', null, 'a'), node('b', 'a', 'b'), node('c', 'b', 'c'), node('d', null, 'd')]) }
  assert.equal(applyOps(deep, [{ op: 'move', id: 'd', parent: 'c', index: 0 }], ids()).failed, 1)
  const tall = { title: 't', nodes: withOrder([node('a', null, 'a'), node('d', null, 'd'), node('e', 'd', 'e'), node('f', 'e', 'f')]) }
  assert.equal(indentOp(tall, 'd'), null)
})

test('indent moves under the previous sibling as its last child; none when it is the first', () => {
  const p = plan()
  assert.deepEqual(indentOp(p, '3'), { op: 'move', id: '3', parent: '2', index: 2 })
  assert.deepEqual(indentOp(p, '2.2'), { op: 'move', id: '2.2', parent: '2.1', index: 0 })
  assert.equal(indentOp(p, '1'), null)
  assert.equal(indentOp(p, '2.1'), null)
  assert.deepEqual(sortedKids(applyOps(p, [indentOp(p, '3')], ids()).plan.nodes, '2').map(n => n.id), ['2.1', '2.2', '3'])
})

test('outdent moves next to the parent, right after it; none at the top level', () => {
  const p = plan()
  assert.deepEqual(outdentOp(p, '2.1'), { op: 'move', id: '2.1', parent: null, index: 2 })
  assert.equal(outdentOp(p, '1'), null)
  const out = applyOps(p, [outdentOp(p, '2.1')], ids()).plan
  assert.deepEqual(sortedKids(out.nodes, null).map(n => n.id), ['1', '2', '2.1', '3'])
  // Indent then outdent is a no-op on the structure.
  const there = applyOps(p, [indentOp(p, '3')], ids()).plan
  assert.deepEqual(shape(applyOps(there, [outdentOp(there, '3')], ids()).plan), shape(p))
})

test('add after and add child build adds at the right place, the child refused at the depth limit', () => {
  const p = plan()
  assert.deepEqual(addAfterOp(p, '2.1'), { op: 'add', parent: '2', index: 1, node: { title: 'New step' } })
  assert.deepEqual(addChildOp(p, '3'), { op: 'add', parent: '3', index: 0, node: { title: 'New step' } })
  const deep = { title: 'd', nodes: withOrder([node('a', null, 'a'), node('b', 'a', 'b'), node('c', 'b', 'c')]) }
  assert.equal(addChildOp(deep, 'c'), null)
})

test('a drop converts the slot to the final index and ignores no-op slots', () => {
  const p = plan()
  assert.deepEqual(dropOp(p, '1', null, 3), { op: 'move', id: '1', parent: null, index: 2 })
  assert.equal(dropOp(p, '1', null, 0), null)
  assert.equal(dropOp(p, '1', null, 1), null)
  assert.deepEqual(dropOp(p, '3', '2', 0), { op: 'move', id: '3', parent: '2', index: 0 })
  assert.equal(dropOp(p, '2', '2.1', 0), null)
})

test('matchCreated finds the real ids of steps the page added, parents first', () => {
  const server = withOrder([...plan().nodes, node('4', null, 'Fresh'), node('4.1', '4', 'Kid')])
  const found = matchCreated(
    new Set(plan().nodes.map(n => n.id)),
    server,
    [
      { id: 'tmp-1', parentId: null, title: 'Fresh' },
      { id: 'tmp-2', parentId: 'tmp-1', title: 'Kid' },
    ],
  )
  assert.deepEqual(found, [['tmp-1', '4'], ['tmp-2', '4.1']])
  assert.deepEqual(remapOps([{ op: 'move', id: 'tmp-1', parent: 'tmp-2', index: 0 }], new Map(found)), [{ op: 'move', id: '4', parent: '4.1', index: 0 }])
})

test('insertAtOp builds an add at a slot and is refused under a full-depth parent', () => {
  const p = plan()
  assert.deepEqual(insertAtOp(p, '2', 1), { op: 'add', parent: '2', index: 1, node: { title: 'New step' } })
  assert.deepEqual(insertAtOp(p, null, 3), { op: 'add', parent: null, index: 3, node: { title: 'New step' } })
  const deep = { title: 'd', nodes: withOrder([node('a', null, 'a'), node('b', 'a', 'b'), node('c', 'b', 'c')]) }
  assert.equal(insertAtOp(deep, 'c', 0), null)
  assert.equal(insertAtOp(p, 'nope', 0), null)
})

test('topmostIds drops a step whose ancestor is selected and keeps plan order', () => {
  const p = plan()
  assert.deepEqual(topmostIds(p.nodes, ['2.1', '3', '2', 'ghost']), ['2', '3'])
  assert.deepEqual(topmostIds(p.nodes, ['2.2', '2.1']), ['2.1', '2.2'])
})

test('removing the top-most selection as one batch keeps undo', () => {
  const p = plan()
  const ops = topmostIds(p.nodes, ['2', '2.1', '3']).map(id => ({ op: 'remove', id }))
  const inverse = inverseBatch(p, ops, idSource([], mk('x')))
  assert.notEqual(inverse, null)
  const removed = applyOps(p, ops, idSource([], mk('y'))).plan
  assert.deepEqual(shape(applyOps(removed, inverse, idSource([], mk('z'))).plan), shape(p))
  const nested = ['2', '2.1'].map(id => ({ op: 'remove', id }))
  assert.equal(inverseBatch(p, nested, idSource([], mk('x'))), null)
})

test('duplicateOps copies each top-most step with its children right after it', () => {
  const p = plan()
  const ops = duplicateOps(p, ['1', '2', '2.1'])
  assert.deepEqual(ops.map(op => [op.parent, op.index, op.node.title]), [[null, 2, 'Two'], [null, 1, 'One']])
  assert.equal(ops[0].node.children.length, 2)
  assert.equal(specCount(ops[0].node), 3)
  const next = applyOps(p, ops, idSource([], mk('n')))
  assert.equal(next.failed, 0)
  assert.deepEqual(sortedKids(next.plan.nodes, null).map(n => n.title), ['One', 'One', 'Two', 'Two', 'Three'])
  const copy = sortedKids(next.plan.nodes, null)[3]
  assert.deepEqual(sortedKids(next.plan.nodes, copy.id).map(n => n.title), ['Two A', 'Two B'])
})

test('pasteOps lands after the anchor or at the top-level end and skips specs that are too deep', () => {
  const p = plan()
  const specs = [{ title: 'A' }, { title: 'B', children: [{ title: 'B1' }] }]
  assert.deepEqual(pasteOps(p, specs, '2.1').map(op => [op.parent, op.index, op.node.title]), [['2', 1, 'A'], ['2', 2, 'B']])
  assert.deepEqual(pasteOps(p, specs, null).map(op => [op.parent, op.index, op.node.title]), [[null, undefined, 'A'], [null, undefined, 'B']])
  const tall = { title: 'T', children: [{ title: 'T1', children: [{ title: 'T2' }] }] }
  assert.equal(MAX_DEPTH, 3)
  assert.equal(pasteOps(p, [tall], '2.1').length, 0)
  assert.equal(pasteOps(p, [tall], '2').length, 1)
  const out = applyOps(p, pasteOps(p, specs, null), idSource([], mk('n')))
  assert.deepEqual(sortedKids(out.plan.nodes, null).map(n => n.title).slice(-2), ['A', 'B'])
})

test('fitsLimits refuses a batch that would pass the step or edit limits the mod enforces', () => {
  const nodes = Array.from({ length: MAX_NODES - 2 }, (_, i) => node(`n${i}`, null, `Step ${i}`))
  const one = { op: 'add', parent: null, node: { title: 'A' } }
  const withKids = { op: 'add', parent: null, node: { title: 'B', children: [{ title: 'C' }, { title: 'D' }] } }
  assert.equal(fitsLimits({ title: '', nodes }, [one, one]), true)
  assert.equal(fitsLimits({ title: '', nodes }, [withKids]), false)
  const many = Array.from({ length: MAX_OPS + 1 }, (_, i) => ({ op: 'update', id: `n${i % 3}`, patch: { title: 'x' } }))
  assert.equal(fitsLimits({ title: '', nodes: [] }, many), false)
})

// The page's undo then redo of a batch of removes, with the server giving every restored step a new id
// (and listing the new steps in reverse, so a same-title match cannot lean on list order).
const undoThenRedo = (start, removeOps) => {
  const groups = removedGroups(start, removeOps)
  const inverse = inverseBatch(start, removeOps, idSource([], mk('x')))
  const afterRemove = applyOps(start, removeOps, idSource([], mk('x'))).plan
  const undone = applyOps(afterRemove, inverse, idSource([], mk('t')))
  const before = new Set(afterRemove.nodes.map(item => item.id))
  const real = new Map(undone.plan.nodes.filter(item => !before.has(item.id)).map((item, at) => [item.id, `real${at}`]))
  const swap = id => real.get(id) ?? id
  const server = {
    ...undone.plan,
    nodes: undone.plan.nodes.map(item => ({ ...item, id: swap(item.id), parentId: item.parentId === null ? null : swap(item.parentId) })).reverse(),
  }
  const found = matchCreated(before, server.nodes, rankCreated(undone.plan, undone.created))
  const idMap = new Map()
  for (const pair of restorePairs(groups, undone.created)) {
    const hit = found.find(([from]) => from === pair.tmpId)
    if (hit) idMap.set(pair.oldId, hit[1])
  }
  for (const [from, to] of found) idMap.set(from, to)

  return { server, redone: applyOps(server, remapOps(removeOps, idMap), idSource([], mk('y'))) }
}

test('redo after undoing a delete removes the restored step and its subtree again', () => {
  const start = plan()
  const target = start.nodes.find(item => start.nodes.some(kid => kid.parentId === item.id))
  const { server, redone } = undoThenRedo(start, [{ op: 'remove', id: target.id }])
  assert.equal(server.nodes.length, start.nodes.length)
  assert.equal(redone.failed, 0)
  assert.equal(redone.plan.nodes.length, start.nodes.length - (1 + descendantIds(start.nodes, target.id).size))
  assert.equal(redone.plan.nodes.some(item => item.title === target.title), false)
})

test('undoing a delete of two same-title siblings keeps them apart so redo removes both', () => {
  const start = {
    title: 'P',
    nodes: [node('a', null, 'Keep'), node('b', null, 'Copy', { order: 1 }), node('c', null, 'Copy', { order: 2 }), node('d', null, 'Tail', { order: 3 })],
  }
  const { redone } = undoThenRedo(start, [{ op: 'remove', id: 'b' }, { op: 'remove', id: 'c' }])
  assert.equal(redone.failed, 0)
  assert.deepEqual(redone.plan.nodes.map(item => item.title).sort(), ['Keep', 'Tail'])
})
