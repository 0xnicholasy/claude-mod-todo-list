import { expect, test } from 'claude-code/testing'
import { DROPPED_NOT_MIRRORED, DROPPED_UNRECOGNISED, IGNORED_UNKNOWN_TASK, ingestTaskCreate, ingestTaskUpdate, ingestTodoWrite } from './ingest'
import { addNodes, emptyPlan, MAX_NODES, progress, removeNode, setPlan } from './plan'
import type { Plan } from './plan'
import type { IngestResult } from './ingest'

const ok = (r: IngestResult): Plan => {
  if ('error' in r) throw new Error(r.error)
  if ('ignored' in r) throw new Error(`ignored: ${r.ignored}`)

  return r.plan
}

const withTask = (): Plan => ok(ingestTaskCreate(emptyPlan(), { id: '7', subject: 'Write docs', activeForm: 'Writing docs' }, 1))

test('TaskCreate adds a top-level task node keyed by the task id', () => {
  const plan = withTask()
  expect(plan.nodes).toHaveLength(1)
  expect(plan.nodes[0]).toMatchObject({
    id: '1',
    parentId: null,
    title: 'Write docs',
    activeForm: 'Writing docs',
    status: 'pending',
    source: 'task',
    externalId: '7',
  })
})

test('TaskCreate is idempotent per externalId', () => {
  const again = ok(ingestTaskCreate(withTask(), { id: '7', subject: 'Other' }, 2))
  expect(again.nodes).toHaveLength(1)
  expect(again.nodes[0]?.title).toBe('Write docs')
})

test('TaskCreate cleans the subject and rejects an empty one', () => {
  const plan = ok(ingestTaskCreate(emptyPlan(), { id: '1', subject: 'a‮b' }, 1))
  expect(plan.nodes[0]?.title).toBe('ab')
  expect('error' in ingestTaskCreate(emptyPlan(), { id: '2', subject: '  ' }, 1)).toBe(true)
})

test('TaskUpdate patches subject, activeForm and status by externalId', () => {
  const plan = ok(ingestTaskUpdate(withTask(), { taskId: '7', subject: 'Ship docs', activeForm: 'Shipping', status: 'in_progress' }, 5))
  expect(plan.nodes[0]).toMatchObject({ title: 'Ship docs', activeForm: 'Shipping', status: 'in_progress', updatedAt: 5 })
  const done = ok(ingestTaskUpdate(plan, { taskId: '7', status: 'completed' }, 6))
  expect(progress(done)).toEqual({ done: 1, total: 1 })
})

test('TaskUpdate with an unknown id is an ignored outcome, not a plan', () => {
  const out = ingestTaskUpdate(withTask(), { taskId: '9', status: 'completed' }, 2)
  expect(out).toEqual({ ignored: IGNORED_UNKNOWN_TASK })
  expect('plan' in out).toBe(false)
})

test('TaskUpdate with status deleted removes the node', () => {
  const start = withTask()
  expect(ok(ingestTaskUpdate(start, { taskId: '7', status: 'deleted' }, 2)).nodes).toEqual([])
})

test('a removed task id is not reused by the next TaskCreate', () => {
  const removed = ok(ingestTaskUpdate(withTask(), { taskId: '7', status: 'deleted' }, 2))
  const next = ok(ingestTaskCreate(removed, { id: '8', subject: 'Next' }, 3))
  expect(next.nodes.map(n => n.id)).toEqual(['2'])
})

test('TodoWrite replaces only the todo-sourced leaves', () => {
  const first = ok(ingestTodoWrite(withTask(), [
    { content: 'A', status: 'pending', activeForm: 'Doing A' },
    { content: 'B', status: 'in_progress', activeForm: 'Doing B' },
  ], 2))
  expect(first.nodes.map(n => `${n.id}:${n.source}:${n.title}`)).toEqual(['1:task:Write docs', '2:todo:A', '3:todo:B'])
  const second = ok(ingestTodoWrite(first, [{ content: 'C', status: 'completed', activeForm: 'Doing C' }], 3))
  expect(second.nodes.map(n => `${n.id}:${n.source}:${n.title}`)).toEqual(['1:task:Write docs', '4:todo:C'])
})

test('plan nodes, task nodes and todo nodes coexist with unique ids across a later set', () => {
  let plan = ok(setPlan(emptyPlan(), 'Goal', [{ title: 'P1', children: [{ title: 'P1a' }] }], 1))
  plan = ok(ingestTaskCreate(plan, { id: '3', subject: 'T' }, 2))
  plan = ok(ingestTodoWrite(plan, [{ content: 'D', status: 'pending', activeForm: 'Doing D' }], 3))
  plan = ok(setPlan(plan, 'Goal 2', [{ title: 'Q1' }, { title: 'Q2' }], 4))
  const ids = plan.nodes.map(n => n.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(plan.title).toBe('Goal 2')
  expect(plan.nodes.filter(n => n.source === 'task').map(n => n.title)).toEqual(['T'])
  expect(plan.nodes.filter(n => n.source === 'todo').map(n => n.title)).toEqual(['D'])
  expect(plan.nodes.filter(n => n.source === 'plan').map(n => n.title)).toEqual(['Q1', 'Q2'])
  // A plan op on the mixed tree still works and removing a task node keeps the others.
  const added = ok(addNodes(plan, null, [{ title: 'Extra' }], 5))
  expect(new Set(added.nodes.map(n => n.id)).size).toBe(added.nodes.length)
  const taskId = added.nodes.find(n => n.source === 'task')?.id ?? ''
  expect(ok(removeNode(added, taskId, 6)).nodes.some(n => n.source === 'task')).toBe(false)
})

test('mirroring respects the node limit', () => {
  let plan = emptyPlan()
  for (let i = 0; i < MAX_NODES; i++) plan = ok(ingestTaskCreate(plan, { id: `${i}`, subject: `t${i}` }, 1))
  expect('error' in ingestTaskCreate(plan, { id: 'x', subject: 'one more' }, 2)).toBe(true)
})

test('the dropped-mirror reasons are fixed strings with no input text in them', () => {
  const subject = 'Sentinel-subject-9f3'
  let plan = emptyPlan()
  for (let i = 0; i < MAX_NODES; i++) plan = ok(ingestTaskCreate(plan, { id: `${i}`, subject: `t${i}` }, 1))
  const failed = ingestTaskCreate(plan, { id: 'x', subject }, 2)
  if (!('error' in failed)) throw new Error('expected the node limit to reject the call')
  for (const reason of [DROPPED_NOT_MIRRORED, DROPPED_UNRECOGNISED]) {
    expect(reason).not.toContain(subject)
    expect(reason).not.toContain(failed.error)
    expect(reason).not.toMatch(/\d/)
  }
  expect(DROPPED_NOT_MIRRORED).not.toBe(DROPPED_UNRECOGNISED)
})

test('a TaskUpdate cannot change the status of a user-owned step, and a TodoWrite keeps what the user set', () => {
  const plan = withTask()
  const owned: Plan = { ...plan, nodes: plan.nodes.map(n => ({ ...n, owner: 'user' as const, detail: 'by hand' })) }
  const refused = ok(ingestTaskUpdate(owned, { taskId: '7', status: 'completed' }, 2))
  expect(refused.nodes[0]?.status).toBe('pending')
  expect(ok(ingestTaskUpdate(owned, { taskId: '7', subject: 'Renamed' }, 2)).nodes[0]?.title).toBe('Renamed')
  const todoPlan = ok(ingestTodoWrite(emptyPlan(), [{ content: 'Ship', status: 'pending' }], 1))
  const mine: Plan = { ...todoPlan, nodes: todoPlan.nodes.map(n => ({ ...n, owner: 'user' as const, detail: 'by hand' })) }
  const again = ok(ingestTodoWrite(mine, [{ content: 'Ship', status: 'completed' }], 2))
  expect(again.nodes[0]).toMatchObject({ owner: 'user', detail: 'by hand', status: 'pending' })
})

// ---- review fixes H2, H13 --------------------------------------------------------------------

const asResult = (r: IngestResult): { plan: Plan; notes?: string[] } => {
  if ('plan' in r) return r
  throw new Error('expected a plan')
}

test('H13: a refused status change on a user-owned step comes back as a note for Claude', () => {
  const plan = withTask()
  const owned: Plan = { ...plan, nodes: plan.nodes.map(n => ({ ...n, owner: 'user' as const })) }
  const update = asResult(ingestTaskUpdate(owned, { taskId: '7', status: 'completed' }, 2))
  expect(update.notes).toEqual(['Step 1 is owned by the user; your status change was not applied. Wait for them to tick it in the workflow builder.'])
  const todoPlan = ok(ingestTodoWrite(emptyPlan(), [{ content: 'Ship', status: 'pending' }], 1))
  const mine: Plan = { ...todoPlan, nodes: todoPlan.nodes.map(n => ({ ...n, owner: 'user' as const })) }
  const again = asResult(ingestTodoWrite(mine, [{ content: 'Ship', status: 'completed' }], 2))
  expect(again.notes?.[0]).toContain('is owned by the user; your status change was not applied')
  expect(asResult(ingestTaskUpdate(owned, { taskId: '7', subject: 'Renamed' }, 2)).notes).toBeUndefined()
})

test('H2: a TodoWrite that leaves out a user-owned todo does not drop it, and a TaskUpdate deleted cannot remove one', () => {
  const todoPlan = ok(ingestTodoWrite(emptyPlan(), [{ content: 'Mine', status: 'pending' }, { content: 'Other', status: 'pending' }], 1))
  const mine: Plan = { ...todoPlan, nodes: todoPlan.nodes.map(n => (n.title === 'Mine' ? { ...n, owner: 'user' as const } : n)) }
  const next = ok(ingestTodoWrite(mine, [{ content: 'Other', status: 'pending' }], 2))
  expect(next.nodes.map(n => n.title).sort()).toEqual(['Mine', 'Other'])
  const plan = withTask()
  const owned: Plan = { ...plan, nodes: plan.nodes.map(n => ({ ...n, owner: 'user' as const })) }
  expect('error' in ingestTaskUpdate(owned, { taskId: '7', status: 'deleted' }, 2)).toBe(true)
})
