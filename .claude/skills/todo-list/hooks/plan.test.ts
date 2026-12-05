import { expect, test } from 'claude-code/testing'
import {
  activeLeaves,
  addNodes,
  moveNode,
  currentNode,
  emptyPlan,
  hasUnfinished,
  progress,
  removeNode,
  rollup,
  setPlan,
  updateNodes,
  validateConcurrency,
} from './plan'
import type { Plan, PlanInputNode, PlanResult } from './plan'

// Unwraps a result that must succeed.
const ok = (r: PlanResult): Plan => {
  if ('error' in r) throw new Error(`expected a plan, got error: ${r.error}`)

  return r.plan
}
const err = (r: PlanResult): string => {
  if ('plan' in r) throw new Error('expected an error, got a plan')

  return r.error
}
const ids = (p: Plan): string[] => p.nodes.map(n => n.id)
const status = (p: Plan, id: string): string | undefined => p.nodes.find(n => n.id === id)?.status

const sample: PlanInputNode[] = [
  { title: 'Read exporter' },
  { title: 'Write writer', children: [{ title: 'Header', children: [{ title: 'Quote' }] }, { title: 'Stream' }] },
  { title: 'Tests' },
]

test('setPlan assigns path ids 1, 1.1, 1.1.1 in tree order with parentId links', () => {
  const plan = ok(setPlan(emptyPlan(), 'CSV export', sample, 10))
  expect(plan.title).toBe('CSV export')
  expect(ids(plan)).toEqual(['1', '2', '2.1', '2.1.1', '2.2', '3'])
  expect(plan.nodes.map(n => n.parentId)).toEqual([null, null, '2', '2.1', '2', null])
  expect(plan.nodes.every(n => n.source === 'plan' && n.updatedAt === 10)).toBe(true)
})

test('add under a parent takes max sibling id + 1 and never reuses a removed id', () => {
  let plan = ok(setPlan(emptyPlan(), 'P', sample, 1))
  plan = ok(addNodes(plan, '2', [{ title: 'Flush' }], 2))
  expect(ids(plan)).toEqual(['1', '2', '2.1', '2.1.1', '2.2', '2.3', '3'])
  plan = ok(removeNode(plan, '2.3', 3))
  plan = ok(addNodes(plan, '2', [{ title: 'Close' }], 4))
  expect(ids(plan)).toContain('2.4')
  expect(ids(plan)).not.toContain('2.3')
  plan = ok(removeNode(plan, '3', 5))
  plan = ok(addNodes(plan, null, [{ title: 'Docs' }], 6))
  expect(ids(plan)).toEqual(['1', '2', '2.1', '2.1.1', '2.2', '2.4', '4'])
})

test('update of an unknown id returns an error listing the valid ids, and changes nothing', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', sample, 1))
  const message = err(updateNodes(plan, [{ id: '1', status: 'completed' }, { id: '9', status: 'completed' }], 2))
  expect(message).toContain('unknown id "9"')
  expect(message).toContain('1, 2, 2.1, 2.1.1, 2.2, 3')
  expect(status(plan, '1')).toBe('pending')
})

test('update sets leaf status, title and note; an empty note clears it; a parent status is refused', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', sample, 1))
  const next = ok(updateNodes(plan, [{ id: '1', status: 'blocked', note: 'flag name?', title: 'Read it' }], 5))
  const node = next.nodes.find(n => n.id === '1')
  expect(node).toMatchObject({ status: 'blocked', note: 'flag name?', title: 'Read it', updatedAt: 5 })
  const cleared = ok(updateNodes(next, [{ id: '1', note: '' }], 6))
  expect(cleared.nodes.find(n => n.id === '1')?.note).toBeUndefined()
  expect(err(updateNodes(plan, [{ id: '2', status: 'completed' }], 2))).toContain('has sub-steps')
})

test('remove drops the subtree and reports an unknown id', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', sample, 1))
  const next = ok(removeNode(plan, '2.1', 2))
  expect(ids(next)).toEqual(['1', '2', '2.2', '3'])
  expect(err(removeNode(plan, '7', 2))).toContain('unknown id "7"')
  expect(ids(ok(removeNode(plan, '2', 2)))).toEqual(['1', '3'])
})

test('rollup: all completed or skipped completes, any in_progress wins, blocked needs none in_progress', () => {
  const base = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', children: [{ title: 'a1' }, { title: 'a2' }] }], 1))
  expect(status(base, '1')).toBe('pending')

  const done = ok(updateNodes(base, [{ id: '1.1', status: 'completed' }, { id: '1.2', status: 'skipped', note: 'n/a' }], 2))
  expect(status(done, '1')).toBe('completed')

  const active = ok(updateNodes(base, [{ id: '1.1', status: 'blocked', note: 'x' }, { id: '1.2', status: 'in_progress' }], 2))
  expect(status(active, '1')).toBe('in_progress')

  const blocked = ok(updateNodes(base, [{ id: '1.1', status: 'blocked', note: 'x' }], 2))
  expect(status(blocked, '1')).toBe('blocked')

  const partial = ok(updateNodes(base, [{ id: '1.1', status: 'completed' }], 2))
  expect(status(partial, '1')).toBe('in_progress')
})

test('rollup climbs more than one level and stamps updatedAt only on parents that changed', () => {
  const base = ok(setPlan(emptyPlan(), 'P', sample, 1))
  const next = ok(updateNodes(base, [{ id: '2.1.1', status: 'in_progress' }], 7))
  expect(status(next, '2.1')).toBe('in_progress')
  expect(status(next, '2')).toBe('in_progress')
  expect(next.nodes.find(n => n.id === '2')?.updatedAt).toBe(7)
  expect(next.nodes.find(n => n.id === '3')?.updatedAt).toBe(1)
  expect(rollup(next, 99)).toEqual(next)
})

test('limits: depth 3, 60 nodes, title 120 characters, note 200 characters', () => {
  const deep: PlanInputNode[] = [{ title: 'a', children: [{ title: 'b', children: [{ title: 'c', children: [{ title: 'd' }] }] }] }]
  expect(err(setPlan(emptyPlan(), 'P', deep, 1))).toContain('deeper than 3')

  const base = ok(setPlan(emptyPlan(), 'P', sample, 1))
  expect(err(addNodes(base, '2.1.1', [{ title: 'too deep' }], 2))).toContain('depth 3')

  const many = Array.from({ length: 61 }, (_, i) => ({ title: `n${i}` }))
  expect(err(setPlan(emptyPlan(), 'P', many, 1))).toContain('limit is 60')
  const sixty = ok(setPlan(emptyPlan(), 'P', many.slice(0, 60), 1))
  expect(sixty.nodes).toHaveLength(60)
  expect(err(addNodes(sixty, null, [{ title: 'one more' }], 2))).toContain('limit is 60')

  expect(err(setPlan(emptyPlan(), 'P', [{ title: 'x'.repeat(121) }], 1))).toContain('limit is 120')
  expect(err(setPlan(emptyPlan(), 'x'.repeat(121), sample, 1))).toContain('limit is 120')
  expect(ok(setPlan(emptyPlan(), 'P', [{ title: 'x'.repeat(120) }], 1)).nodes).toHaveLength(1)

  expect(err(updateNodes(base, [{ id: '1', note: 'n'.repeat(201) }], 2))).toContain('limit is 200')
  expect(ok(updateNodes(base, [{ id: '1', note: 'n'.repeat(200) }], 2)).nodes[0]?.note).toHaveLength(200)
})

test('a title containing an escape sequence is stored cleaned', () => {
  const plan = ok(setPlan(emptyPlan(), 'Plan\u001b[2J', [{ title: 'Wipe\u001b[2J screen', activeForm: 'Wiping‮' }], 1))
  expect(plan.title).toBe('Plan [2J')
  expect(plan.nodes[0]?.title).toBe('Wipe [2J screen')
  expect(plan.nodes[0]?.activeForm).toBe('Wiping')
  const next = ok(updateNodes(plan, [{ id: '1', title: 'T\u001b[2J', note: 'N\u001b[2J' }], 2))
  expect(next.nodes[0]).toMatchObject({ title: 'T [2J', note: 'N [2J' })
})

test('every op returns an error instead of throwing on bad input', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', sample, 1))
  expect(err(setPlan(emptyPlan(), 'P', [], 1))).toContain('no nodes')
  expect(err(setPlan(emptyPlan(), '  ', sample, 1))).toContain('plan title is empty')
  expect(err(addNodes(plan, '8', [{ title: 'x' }], 2))).toContain('unknown parent "8"')
  expect(err(updateNodes(plan, [{ id: '1', status: 'done' as 'completed' }], 2))).toContain('unknown status')
  const malformed = [{ title: 42 }] as unknown as PlanInputNode[] // a runtime shape the types forbid
  expect(err(setPlan(emptyPlan(), 'P', malformed, 1))).toContain('must be text')
  expect(err(setPlan(emptyPlan(), 'P', undefined as unknown as PlanInputNode[], 1))).not.toBe('')
})

test('set keeps todo and task nodes and numbers new top-level ids after them', () => {
  const kept: Plan = {
    title: 'old',
    nodes: [{ id: '1', parentId: null, title: 'from TodoWrite', status: 'pending', source: 'todo', updatedAt: 0 }],
    issued: [], rev: 0, approval: { state: 'none', approvedRev: 0, approvedAt: 0 },
  }
  const plan = ok(setPlan(kept, 'New', [{ title: 'planned' }], 5))
  expect(plan.nodes.map(n => [n.id, n.source])).toEqual([['1', 'todo'], ['2', 'plan']])
})

test('progress counts leaves, with skipped counted as done', () => {
  const base = ok(setPlan(emptyPlan(), 'P', sample, 1))
  expect(progress(base)).toEqual({ done: 0, total: 4 })
  const next = ok(updateNodes(base, [{ id: '1', status: 'completed' }, { id: '2.2', status: 'skipped', note: 'n/a' }], 2))
  expect(progress(next)).toEqual({ done: 2, total: 4 })
  expect(progress(emptyPlan())).toEqual({ done: 0, total: 0 })
})

test('currentNode is the first in_progress leaf, else the first pending leaf, else null', () => {
  const base = ok(setPlan(emptyPlan(), 'P', sample, 1))
  expect(currentNode(base)?.id).toBe('1')
  const mid = ok(updateNodes(base, [{ id: '1', status: 'completed' }, { id: '2.2', status: 'in_progress' }], 2))
  expect(currentNode(mid)?.id).toBe('2.2')
  const next = ok(updateNodes(mid, [{ id: '2.2', status: 'completed' }], 3))
  expect(currentNode(next)?.id).toBe('2.1.1')
  const all = ok(
    updateNodes(next, [{ id: '2.1.1', status: 'completed' }, { id: '3', status: 'completed' }], 4),
  )
  expect(currentNode(all)).toBeNull()
  expect(currentNode(emptyPlan())).toBeNull()
})

test('hasUnfinished is true while a leaf is pending, in_progress or blocked', () => {
  const base = ok(setPlan(emptyPlan(), 'P', [{ title: 'A' }, { title: 'B' }], 1))
  expect(hasUnfinished(base)).toBe(true)
  const blocked = ok(updateNodes(base, [{ id: '1', status: 'completed' }, { id: '2', status: 'blocked', note: 'x' }], 2))
  expect(hasUnfinished(blocked)).toBe(true)
  const finished = ok(updateNodes(base, [{ id: '1', status: 'completed' }, { id: '2', status: 'skipped', note: 'n/a' }], 2))
  expect(hasUnfinished(finished)).toBe(false)
  expect(hasUnfinished(emptyPlan())).toBe(false)
})

test('removing the last child resets the parent to pending instead of keeping its derived status', () => {
  const base = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', children: [{ title: 'a1' }] }], 1))
  const done = ok(updateNodes(base, [{ id: '1.1', status: 'completed' }], 2))
  expect(status(done, '1')).toBe('completed')
  const next = ok(removeNode(done, '1.1', 3))
  expect(status(next, '1')).toBe('pending')
  expect(progress(next)).toEqual({ done: 0, total: 1 })
})

const par = (): Plan =>
  ok(
    setPlan(
      emptyPlan(),
      'P',
      [
        { title: 'Group', parallel: true, children: [{ title: 'A' }, { title: 'B' }] },
        { title: 'Seq', children: [{ title: 'C' }, { title: 'D' }] },
      ],
      1,
    ),
  )
const flag = (p: Plan, id: string): boolean | undefined => p.nodes.find(n => n.id === id)?.parallel

test('parallel survives set, add and update, and false clears it', () => {
  let plan = par()
  expect(flag(plan, '1')).toBe(true)
  expect(flag(plan, '2')).toBeUndefined()
  plan = ok(addNodes(plan, null, [{ title: 'More', parallel: true, children: [{ title: 'X' }] }], 2))
  expect(flag(plan, '3')).toBe(true)
  plan = ok(updateNodes(plan, [{ id: '2', parallel: true }], 3))
  expect(flag(plan, '2')).toBe(true)
  plan = ok(updateNodes(plan, [{ id: '1', parallel: false }], 4))
  expect(flag(plan, '1')).toBeUndefined()
})

test('parallel on a leaf is rejected in set, add and update', () => {
  expect(err(setPlan(emptyPlan(), 'P', [{ title: 'Leaf', parallel: true }], 1))).toContain('parallel')
  expect(err(addNodes(par(), null, [{ title: 'Leaf', parallel: true }], 2))).toContain('parallel')
  expect(err(updateNodes(par(), [{ id: '1.1', parallel: true }], 2))).toContain('parallel')
})

test('two in_progress leaves under a parallel parent are allowed', () => {
  const plan = ok(updateNodes(par(), [{ id: '1.1', status: 'in_progress' }, { id: '1.2', status: 'in_progress' }], 2))
  expect(status(plan, '1.1')).toBe('in_progress')
  expect(status(plan, '1.2')).toBe('in_progress')
  expect(validateConcurrency(plan)).toBeNull()
})

test('two in_progress leaves across non-parallel branches are rejected naming both ids', () => {
  const message = err(updateNodes(par(), [{ id: '1.1', status: 'in_progress' }, { id: '2.1', status: 'in_progress' }], 2))
  expect(message).toContain('"1.1"')
  expect(message).toContain('"2.1"')
  expect(message).toContain('"parallel": true')
  const sibling = err(updateNodes(par(), [{ id: '2.1', status: 'in_progress' }, { id: '2.2', status: 'in_progress' }], 2))
  expect(sibling).toContain('"2.1"')
  expect(sibling).toContain('"2.2"')
})

test('a parallel group inside a sequential parent does not allow a sibling leaf to run alongside', () => {
  const plan = ok(
    setPlan(
      emptyPlan(),
      'P',
      [{ title: 'Seq', children: [{ title: 'Group', parallel: true, children: [{ title: 'A' }, { title: 'B' }] }, { title: 'Next' }] }],
      1,
    ),
  )
  const both = ok(updateNodes(plan, [{ id: '1.1.1', status: 'in_progress' }, { id: '1.1.2', status: 'in_progress' }], 2))
  expect(validateConcurrency(both)).toBeNull()
  const message = err(updateNodes(both, [{ id: '1.2', status: 'in_progress' }], 3))
  expect(message).toContain('"1.2"')
})

test('activeLeaves returns every in_progress leaf in tree order and skips parents', () => {
  expect(activeLeaves(par())).toEqual([])
  const set = ok(updateNodes(par(), [{ id: '1.2', status: 'in_progress' }, { id: '1.1', status: 'in_progress' }], 2))
  expect(activeLeaves(set).map(n => n.id)).toEqual(['1.1', '1.2'])
  expect(currentNode(set)?.id).toBe('1.1')
})

test('clearing parallel while two children are in_progress is rejected and leaves the plan untouched', () => {
  const running = ok(updateNodes(par(), [{ id: '1.1', status: 'in_progress' }, { id: '1.2', status: 'in_progress' }], 2))
  const message = err(updateNodes(running, [{ id: '1', parallel: false }], 3))
  expect(message).toContain('"1.1"')
  expect(flag(running, '1')).toBe(true)
})

test('removing the last child of a parallel parent clears its parallel flag', () => {
  let plan = ok(removeNode(par(), '1.1', 2))
  expect(flag(plan, '1')).toBe(true)
  plan = ok(removeNode(plan, '1.2', 3))
  expect(flag(plan, '1')).toBeUndefined()
})

// ---- workflow builder fields -----------------------------------------------------------------

const idsOf = (p: Plan): string[] => p.nodes.map(n => n.id)

test('move reorders and re-parents a subtree, keeps ids and lists siblings in the new order', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', sample, 1))
  const moved = ok(moveNode(plan, '3', '2', 0, 2))
  expect(idsOf(moved)).toEqual(['1', '2', '3', '2.1', '2.1.1', '2.2'])
  expect(moved.nodes.find(n => n.id === '3')?.parentId).toBe('2')
  const top = ok(moveNode(moved, '2.2', null, 0, 3))
  expect(idsOf(top)).toEqual(['2.2', '1', '2', '3', '2.1', '2.1.1'])
})

test('move rejects a cycle and a tree deeper than 3 levels, and leaves the plan alone', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', sample, 1))
  expect(err(moveNode(plan, '2', '2.1.1', 0, 2))).toContain('inside the step being moved')
  expect(err(moveNode(plan, '2', '2', 0, 2))).toContain('inside the step being moved')
  // "2" has height 3, so it cannot sit under "1" (depth 2 for it, 4 for its deepest child).
  expect(err(moveNode(plan, '2', '1', 0, 2))).toContain('limit is 3')
  expect(err(moveNode(plan, '3', '2.1.1', 0, 2))).toContain('limit is 3')
  expect(err(moveNode(plan, '9', null, 0, 2))).toContain('unknown id')
})

test('a node moved out of its id path still counts depth, sorting and removal by parent links', () => {
  let plan = ok(setPlan(emptyPlan(), 'P', sample, 1))
  plan = ok(moveNode(plan, '2.1', null, 1, 2))
  // "2.1" is top level now, so a child fits under its child "2.1.1".
  plan = ok(addNodes(plan, '2.1.1', [{ title: 'Deep' }], 3))
  expect(err(addNodes(plan, '2.1.1.1', [{ title: 'Too deep' }], 4))).toContain('depth 3')
  plan = ok(removeNode(plan, '2.1', 5))
  expect(plan.nodes.some(n => n.id.startsWith('2.1'))).toBe(false)
  expect(idsOf(plan)).toEqual(['1', '2', '2.2', '3'])
})

test('Claude cannot change the status of a user-owned step, the user can, and other fields stay editable', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', [{ title: 'Pay', owner: 'user' }, { title: 'Code' }], 1))
  expect(err(updateNodes(plan, [{ id: '1', status: 'completed' }], 2))).toBe(
    'Step 1 is owned by the user. They mark it done in the workflow builder; wait for them or ask them.',
  )
  expect(status(ok(updateNodes(plan, [{ id: '1', status: 'completed' }], 2, 'user')), '1')).toBe('completed')
  const edited = ok(updateNodes(plan, [{ id: '1', title: 'Pay the invoice', detail: 'Use the card\nin the vault' }], 2))
  expect(edited.nodes[0]).toMatchObject({ title: 'Pay the invoice', detail: 'Use the card\nin the vault', owner: 'user' })
})

test('detail and doneWhen are length-limited and an update can clear them', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', detail: 'how', doneWhen: 'it works' }], 1))
  expect(plan.nodes[0]).toMatchObject({ detail: 'how', doneWhen: 'it works' })
  expect(err(setPlan(emptyPlan(), 'P', [{ title: 'A', detail: 'x'.repeat(2001) }], 1))).toContain('limit is 2000')
  expect(err(setPlan(emptyPlan(), 'P', [{ title: 'A', doneWhen: 'x'.repeat(401) }], 1))).toContain('limit is 400')
  const cleared = ok(updateNodes(plan, [{ id: '1', detail: '', doneWhen: '' }], 2))
  expect(cleared.nodes[0]?.detail).toBeUndefined()
  expect(cleared.nodes[0]?.doneWhen).toBeUndefined()
})

// ---- review fixes H1, H2, H5, H14 ------------------------------------------------------------

const notesOf = (r: PlanResult): string[] => ('plan' in r ? (r.notes ?? []) : [])

test('H1: a leaf with its own work that gains a first child hands that work to a new first sub-step', () => {
  const base = ok(setPlan(emptyPlan(), 'P', [{ title: 'Step', detail: 'how', doneWhen: 'done', owner: 'user' }], 1))
  const started = ok(updateNodes(base, [{ id: '1', status: 'in_progress' }], 2, 'user'))
  const added = addNodes(started, '1', [{ title: 'Sub' }], 3, 'user')
  const next = ok(added)
  const first = next.nodes.filter(n => n.parentId === '1').sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0]
  expect(first).toMatchObject({ id: '1.2', title: 'Step', detail: 'how', doneWhen: 'done', owner: 'user', status: 'in_progress' })
  const parent = next.nodes.find(n => n.id === '1')
  expect(parent?.detail).toBeUndefined()
  expect(parent?.owner).toBeUndefined()
  expect(parent?.title).toBe('Step')
  expect(notesOf(added)[0]).toContain("1's own work moved to 1.2")
  // A leaf with nothing of its own is not split.
  const plain = ok(setPlan(emptyPlan(), 'P', [{ title: 'Step' }], 1))
  expect(ids(ok(addNodes(plain, '1', [{ title: 'Sub' }], 2)))).toEqual(['1', '1.1'])
})

test('H1: moving a node under a leaf with work splits that leaf too', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', detail: 'how' }, { title: 'B' }], 1))
  const moved = moveNode(plan, '2', '1', 0, 2, 'user')
  const next = ok(moved)
  expect(next.nodes.find(n => n.id === '1.1')).toMatchObject({ title: 'A', detail: 'how' })
  expect(next.nodes.filter(n => n.parentId === '1').map(n => n.id).sort()).toEqual(['1.1', '2'])
  expect(notesOf(moved)).toHaveLength(1)
})

test('H1: updating a step that became a group names its sub-steps and says nothing was applied', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', [{ title: 'G', children: [{ title: 'a', owner: 'user' }, { title: 'b' }] }, { title: 'Other' }], 1))
  const message = err(updateNodes(plan, [{ id: '2', status: 'completed' }, { id: '1', status: 'in_progress' }], 2))
  expect(message).toBe('"1" has sub-steps (1.1 owner user, 1.2), so its status comes from them; update a leaf. Nothing in this update was applied.')
})

test('H2: Claude cannot flip a user-owned step to itself and then complete it, in one batch or two', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', [{ title: 'Review', owner: 'user' }], 1))
  expect(err(updateNodes(plan, [{ id: '1', owner: 'claude' }, { id: '1', status: 'completed' }], 2))).toContain('owned by the user')
  expect(err(updateNodes(plan, [{ id: '1', owner: 'both' }], 2))).toContain('owner cannot be changed')
  expect('plan' in updateNodes(plan, [{ id: '1', owner: 'claude' }], 2, 'user')).toBe(true)
})

test('H2: Claude cannot remove a user-owned step or a group that holds one; the user can', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', [{ title: 'G', children: [{ title: 'Mine', owner: 'user' }] }], 1))
  expect(err(removeNode(plan, '1.1', 2))).toContain('owned by the user')
  expect(err(removeNode(plan, '1', 2))).toContain('owned by the user')
  expect('plan' in removeNode(plan, '1.1', 2, 'user')).toBe(true)
})

test('H5: Claude cannot set a plan the user has worked in, and a set never reuses an issued id', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', [{ title: 'A' }, { title: 'B' }], 1))
  const edited = ok(updateNodes(plan, [{ id: '1', title: 'Mine' }], 2, 'user'))
  expect(err(setPlan(edited, 'Q', [{ title: 'New' }], 3))).toBe(
    'The user has edited this plan in the workflow builder. Use add, update, remove or move instead of set.',
  )
  // Ids carry over a set when the user did not touch the plan.
  const again = ok(setPlan(plan, 'Q', [{ title: 'New' }], 3))
  expect(ids(again)).toEqual(['3'])
  expect(again.structureRev).toBe(1)
})

test('H14: depth follows the parent chain, not the id text', () => {
  const plan = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', children: [{ title: 'B', children: [{ title: 'C' }] }] }], 1))
  // 1.1.1 moved to the top level keeps its long id but is at depth 1: it can take children again.
  const top = ok(moveNode(plan, '1.1.1', null, 0, 2))
  expect('plan' in addNodes(top, '1.1.1', [{ title: 'D', children: [{ title: 'E' }] }], 3)).toBe(true)
  // A short id placed at depth 3 cannot.
  const flat = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', children: [{ title: 'B', children: [{ title: 'C' }] }] }, { title: 'Z' }], 1))
  const deep = ok(moveNode(flat, '2', '1.1', 0, 2))
  expect(err(addNodes(deep, '2', [{ title: 'x' }], 3))).toContain('depth 3')
})
