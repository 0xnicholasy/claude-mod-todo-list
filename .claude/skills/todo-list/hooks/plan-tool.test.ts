import { expect, test } from 'claude-code/testing'
import { emptyPlan, setPlan, updateNodes } from './plan'
import type { Plan } from './plan'
import { applyPlanOp, formatForModel, formatNode, parsePlanInput, PLAN_INPUT_SCHEMA, PLAN_TOOL_DESCRIPTION, PLAN_TOOL_SHORT_NAME, touchesPlan } from './plan-tool'
import type { PlanOp } from './plan-tool'

const parsed = (raw: unknown): PlanOp => {
  const r = parsePlanInput(raw)
  if ('error' in r) throw new Error(`expected an op, got ${r.error}`)

  return r.parsed
}
const errorOf = (raw: unknown): string => {
  const r = parsePlanInput(raw)
  if ('parsed' in r) throw new Error('expected an error')

  return r.error
}
const built = (r: ReturnType<typeof setPlan>): Plan => {
  if ('error' in r) throw new Error(r.error)

  return r.plan
}

const realistic: Record<string, unknown> = {
  set: {
    op: 'set',
    title: 'CSV export',
    nodes: [{ title: 'Read exporter', activeForm: 'Reading exporter' }, { title: 'Write writer', children: [{ title: 'Header' }, { title: 'Quote', children: [{ title: 'Commas' }] }] }],
  },
  add: { op: 'add', parent: '2', nodes: [{ title: 'Stream' }] },
  update: { op: 'update', updates: [{ id: '1', status: 'completed' }, { id: '2.1', status: 'blocked', note: 'flag name?' }] },
  remove: { op: 'remove', id: '2.1' },
  move: { op: 'move', id: '2.1', parent: '1', index: 0 },
  show: { op: 'show' },
}

test('each op parses from a realistic raw object', () => {
  expect(PLAN_TOOL_SHORT_NAME).toBe('plan')
  expect(parsed(realistic.set)).toEqual({
    op: 'set',
    title: 'CSV export',
    nodes: [{ title: 'Read exporter', activeForm: 'Reading exporter' }, { title: 'Write writer', children: [{ title: 'Header' }, { title: 'Quote', children: [{ title: 'Commas' }] }] }],
  })
  expect(parsed(realistic.add)).toEqual({ op: 'add', parent: '2', nodes: [{ title: 'Stream' }] })
  expect(parsed({ op: 'add', nodes: [{ title: 'Top' }] })).toEqual({ op: 'add', parent: null, nodes: [{ title: 'Top' }] })
  expect(parsed(realistic.update)).toEqual({
    op: 'update',
    updates: [{ id: '1', status: 'completed' }, { id: '2.1', status: 'blocked', note: 'flag name?' }],
  })
  expect(parsed(realistic.remove)).toEqual({ op: 'remove', id: '2.1' })
  expect(parsed(realistic.move)).toEqual({ op: 'move', id: '2.1', parent: '1', index: 0 })
  expect(parsed(realistic.show)).toEqual({ op: 'show' })
})

test('the schema op enum equals the ops the parser accepts', () => {
  const props = PLAN_INPUT_SCHEMA.properties as Record<string, { enum?: string[] }>
  const schemaOps = props.op?.enum ?? []
  expect([...schemaOps].sort()).toEqual(Object.keys(realistic).sort())
  for (const op of schemaOps) expect(parsed(realistic[op]).op).toBe(op)
  expect(errorOf({ op: 'rename' })).toContain('unknown op "rename"')
})

test('the schema nests children to depth 3 without $ref', () => {
  const text = JSON.stringify(PLAN_INPUT_SCHEMA)
  expect(text.includes('$ref')).toBe(false)
  const props = PLAN_INPUT_SCHEMA.properties as Record<string, { items?: Record<string, unknown> }>
  let level = props.nodes?.items
  let depth = 0
  while (level !== undefined) {
    depth++
    const kids = (level.properties as Record<string, { items?: Record<string, unknown> }>).children
    level = kids?.items
  }
  expect(depth).toBe(3)
})

test('the description is 3 to 12 sentences covering the plan rules and the workflow fields', () => {
  const sentences = PLAN_TOOL_DESCRIPTION.split(/(?<=\.)\s+/)
  expect(sentences.length >= 3 && sentences.length <= 12).toBe(true)
  for (const word of ['set', 'in_progress', 'completed', 'blocked', 'skipped', 'note', 'add', 'detail', 'doneWhen', 'owner', 'move', 'approval']) expect(PLAN_TOOL_DESCRIPTION).toContain(word)
})

test('missing op, a wrong-typed field and depth 4 each give a specific error', () => {
  expect(errorOf({ title: 'x', nodes: [] })).toBe('Error: missing "op"; use one of set, add, update, remove, move, show')
  expect(errorOf('set')).toContain('got a string')
  expect(errorOf({ op: 'set', title: 'T', nodes: [{ title: 5 }] })).toBe('Error: nodes[0].title must be a string, got a number')
  expect(errorOf({ op: 'update', updates: [{ id: '1', status: 'done' }] })).toContain('updates[0].status "done" is unknown')
  expect(errorOf({ op: 'remove', id: 3 })).toBe('Error: op remove needs an "id" string, got a number')
  const deep = { title: 'a', children: [{ title: 'b', children: [{ title: 'c', children: [{ title: 'd' }] }] }] }
  expect(errorOf({ op: 'set', title: 'T', nodes: [deep] })).toContain('nodes[0].children[0].children[0].children is too deep')
})

test('formatForModel lists every id and status word with no ANSI and a header', () => {
  const plan = built(setPlan(emptyPlan(), 'CSV export', [{ title: 'Read' }, { title: 'Write', children: [{ title: 'Header' }, { title: 'Quote' }] }], 1))
  const done = applyPlanOp(plan, parsed({ op: 'update', updates: [{ id: '1', status: 'completed' }, { id: '2.1', status: 'in_progress' }, { id: '2.2', status: 'skipped', note: 'n/a' }] }), 2)
  if ('error' in done) throw new Error(done.error)
  const text = formatForModel(done.plan)
  const blocked = applyPlanOp(done.plan, parsed({ op: 'update', updates: [{ id: '2.1', status: 'blocked', note: 'why' }] }), 3)
  if ('error' in blocked) throw new Error(blocked.error)
  expect(formatForModel(blocked.plan)).toContain('[blocked] Header (why)')
  for (const id of ['1', '2', '2.1', '2.2']) expect(text).toContain(`${id} [`)
  for (const word of ['completed', 'in_progress', 'skipped']) expect(text).toContain(`[${word}]`)
  expect(text).toContain('Plan: CSV export (2/3 done)')
  expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text)).toBe(false)
  expect(formatForModel(emptyPlan())).toContain('No plan yet')
})

test('formatForModel strips ANSI from titles and caps output at 4000 chars', () => {
  const nodes = Array.from({ length: 60 }, (_, i) => ({ title: `\u001b[31mStep ${i} ${'x'.repeat(100)}` }))
  const plan = built(setPlan(emptyPlan(), 'Big', nodes, 1))
  const text = formatForModel(plan)
  expect(text.length <= 4000).toBe(true)
  expect(text.includes('\u001b')).toBe(false)
  expect(text).toContain('more nodes not shown')
  expect(text).toContain('1 [pending]')
})

test('applyPlanOp runs set, add, update, remove and show against the plan', () => {
  const empty = emptyPlan()
  const set = applyPlanOp(empty, parsed(realistic.set), 5)
  if ('error' in set) throw new Error(set.error)
  expect(set.plan.nodes.map(n => n.id)).toEqual(['1', '2', '2.1', '2.2', '2.2.1'])
  expect(set.text).toContain('Plan: CSV export')

  const add = applyPlanOp(set.plan, parsed(realistic.add), 6)
  if ('error' in add) throw new Error(add.error)
  expect(add.plan.nodes.some(n => n.id === '2.3')).toBe(true)

  const upd = applyPlanOp(add.plan, parsed(realistic.update), 7)
  if ('error' in upd) throw new Error(upd.error)
  expect(upd.plan.nodes.find(n => n.id === '2.1')?.status).toBe('blocked')
  expect(upd.text).toMatch(/^Updated: 1 completed, 1 blocked\. Plan \d+\/\d+ done; next: /)
  expect(upd.text).not.toContain('Plan: CSV export')
  const full = applyPlanOp(add.plan, parsed(realistic.update), 7, true)
  if ('error' in full) throw new Error(full.error)
  expect(full.text).toContain('2.1 [blocked] Header (flag name?)')

  const rem = applyPlanOp(upd.plan, parsed(realistic.remove), 8)
  if ('error' in rem) throw new Error(rem.error)
  expect(rem.plan.nodes.some(n => n.id === '2.1')).toBe(false)

  const show = applyPlanOp(rem.plan, parsed(realistic.show), 9)
  if ('error' in show) throw new Error(show.error)
  expect(show.plan).toBe(rem.plan)
  expect(show.text).toBe(formatForModel(rem.plan))
})

test('the update result names the next step with the owner tag and note its tree line carries', () => {
  const set = built(setPlan(emptyPlan(), 'T', [{ title: 'A' }, { title: 'Mine', owner: 'user' }], 1))
  const r = applyPlanOp(set, parsed({ op: 'update', updates: [{ id: '1', status: 'completed' }] }), 2)
  expect('text' in r && r.text).toBe('Updated: 1 completed. Plan 1/2 done; next: 2 [pending] (owner: user) Mine')
  const started = built(updateNodes(set, [{ id: '1', status: 'completed' }, { id: '2', note: 'now' }], 2))
  const r2 = applyPlanOp(started, parsed({ op: 'update', updates: [{ id: '2', note: 'now' }] }), 3)
  expect('text' in r2 && r2.text).toContain('next: 2 [pending] (owner: user) Mine (now)')
})

test('formatForModel prints a finished subtree as one line with a count and keeps unfinished steps whole', () => {
  const set = built(setPlan(emptyPlan(), 'T', [{ title: 'Done group', children: [{ title: 'a' }, { title: 'b' }] }, { title: 'Open group', children: [{ title: 'c' }, { title: 'd' }] }], 1))
  const done = built(updateNodes(set, [{ id: '1.1', status: 'completed' }, { id: '1.2', status: 'skipped' }, { id: '2.1', status: 'in_progress' }], 2))
  const text = formatForModel(done)
  expect(text).toContain('1 [completed] Done group (2 finished sub-steps hidden; show 1 to list)')
  expect(text).not.toContain('1.1')
  expect(text).not.toContain('1.2')
  expect(text).toContain('2 [in_progress] Open group')
  expect(text).toContain('2.1 [in_progress] c')
  expect(text).toContain('2.2 [pending] d')
})

test('a finished subtree with a skipped step that has a note stays listed, and show lists a parent\'s substeps', () => {
  const set = built(setPlan(emptyPlan(), 'T', [{ title: 'Group', children: [{ title: 'a' }, { title: 'b' }] }, { title: 'Next' }], 1))
  const done = built(updateNodes(set, [{ id: '1.1', status: 'completed' }, { id: '1.2', status: 'skipped', note: 'n/a' }], 2))
  const text = formatForModel(done)
  expect(text).toContain('1.2 [skipped] b (n/a)')
  expect(text).not.toContain('hidden')
  const all = built(updateNodes(set, [{ id: '1.1', status: 'completed' }, { id: '1.2', status: 'completed' }], 2))
  expect(formatNode(all, '1')).toContain('1.2 [completed] b')
})

test('the update result names the next step with its how and done-when, and blocked steps when none is ready', () => {
  const set = built(setPlan(emptyPlan(), 'T', [{ title: 'A' }, { title: 'B', detail: 'do it', doneWhen: 'it is done' }, { title: 'C' }], 1))
  const r = applyPlanOp(set, parsed({ op: 'update', updates: [{ id: '1', status: 'completed' }] }), 2)
  expect('text' in r && r.text).toBe('Updated: 1 completed. Plan 1/3 done; next: 2 [pending] B\n  how: do it\n  done when: it is done')
  const blocked = built(updateNodes(set, [{ id: '1', status: 'completed' }, { id: '2', status: 'blocked', note: 'x' }], 2))
  const r2 = applyPlanOp(blocked, parsed({ op: 'update', updates: [{ id: '3', status: 'blocked', note: 'y' }] }), 3)
  expect('text' in r2 && r2.text).toBe('Updated: 1 blocked. Plan 1/3 done; no step ready; 2 blocked: 2, 3')
  const finished = built(updateNodes(set, [{ id: '1', status: 'completed' }, { id: '2', status: 'completed' }], 2))
  const r3 = applyPlanOp(finished, parsed({ op: 'update', updates: [{ id: '3', status: 'skipped' }] }), 3)
  expect('text' in r3 && r3.text).toContain('no step left')
})

test('applyPlanOp returns Error-prefixed text for a rejected op and leaves the caller plan untouched', () => {
  const plan = built(setPlan(emptyPlan(), 'T', [{ title: 'A' }], 1))
  const r = applyPlanOp(plan, parsed({ op: 'remove', id: '9' }), 2)
  expect('error' in r && r.error.startsWith('Error: unknown id "9"')).toBe(true)
  expect(plan.nodes.length).toBe(1)
  const dup = applyPlanOp(plan, parsed({ op: 'update', updates: [{ id: '1', status: 'completed' }, { id: '7', note: 'x' }] }), 3)
  expect('error' in dup).toBe(true)
  expect(plan.nodes[0]?.status).toBe('pending')
})

test('formatForModel never cuts a node line in half, at any plan size', () => {
  for (let n = 1; n <= 60; n++) {
    const nodes = Array.from({ length: n }, (_, i) => ({ title: `S${i}${'x'.repeat(100)}` }))
    const text = formatForModel(built(setPlan(emptyPlan(), 'Big', nodes, 1)))
    expect(text.length <= 4000).toBe(true)
    for (const line of text.split('\n').slice(1)) expect(/^\d+ \[pending\] S\d+x{100}$|^\.\.\. \d+ more nodes not shown/.test(line)).toBe(true)
  }
})

test('formatForModel keeps a long final line whole instead of slicing it', () => {
  for (let len = 40; len <= 120; len += 3) {
    for (let n = 2; n <= 60; n++) {
      const nodes = Array.from({ length: n }, (_, i) => ({ title: i === n - 1 ? 'y'.repeat(120) : `${'x'.repeat(len)}` }))
      const text = formatForModel(built(setPlan(emptyPlan(), 'Big', nodes, 1)))
      expect(text.length <= 4000).toBe(true)
      for (const line of text.split('\n').slice(1)) expect(/^\d+ \[pending\] (x+|y{120})$|^\.\.\. \d+ more nodes not shown/.test(line)).toBe(true)
    }
  }
})

test('touchesPlan is false for show and true for every op that writes the plan', () => {
  expect(touchesPlan(parsed({ op: 'show' }))).toBe(false)
  expect(touchesPlan(parsed({ op: 'set', title: 'T', nodes: [{ title: 'A' }] }))).toBe(true)
  expect(touchesPlan(parsed({ op: 'add', nodes: [{ title: 'A' }] }))).toBe(true)
  expect(touchesPlan(parsed({ op: 'update', updates: [{ id: '1', status: 'completed' }] }))).toBe(true)
  expect(touchesPlan(parsed({ op: 'remove', id: '1' }))).toBe(true)
})

test('parallel parses at depth 1 to 3 and in updates', () => {
  const nodes = [{ title: 'A', parallel: true, children: [{ title: 'B', parallel: false, children: [{ title: 'C' }] }] }]
  const r = parsePlanInput({ op: 'set', title: 'P', nodes })
  if (!('parsed' in r) || r.parsed.op !== 'set') throw new Error('expected a parsed set')
  expect(r.parsed.nodes[0]?.parallel).toBe(true)
  expect(r.parsed.nodes[0]?.children?.[0]?.parallel).toBe(false)
  const u = parsePlanInput({ op: 'update', updates: [{ id: '1', parallel: true }] })
  if (!('parsed' in u) || u.parsed.op !== 'update') throw new Error('expected a parsed update')
  expect(u.parsed.updates[0]?.parallel).toBe(true)
})

test('a non-boolean parallel gives an error naming the field', () => {
  const a = parsePlanInput({ op: 'set', title: 'P', nodes: [{ title: 'A', children: [{ title: 'B', parallel: 'yes' }] }] })
  expect('error' in a && a.error).toContain('nodes[0].children[0].parallel must be a boolean')
  const b = parsePlanInput({ op: 'update', updates: [{ id: '1', parallel: 1 }] })
  expect('error' in b && b.error).toContain('updates[0].parallel must be a boolean')
})

test('formatForModel marks a parallel parent and the schema offers parallel at every depth', () => {
  const plan = setPlan(emptyPlan(), 'P', [{ title: 'Group', parallel: true, children: [{ title: 'A' }, { title: 'B' }] }], 1)
  if ('error' in plan) throw new Error(plan.error)
  expect(formatForModel(plan.plan)).toContain('1 [pending] Group [parallel]')
  expect(formatForModel(plan.plan)).not.toContain('1.1 [pending] A [parallel]')
  expect(JSON.stringify(PLAN_INPUT_SCHEMA).split('"parallel"').length - 1).toBe(4)
})

test('formatForModel gives every node id, status and owner, but how and done-when only for the working step and the first pending leaf', () => {
  const nodes = [
    { title: 'Pay', owner: 'user' as const, detail: 'card in the vault', doneWhen: 'receipt saved' },
    { title: 'Code', detail: 'write the parser', doneWhen: 'tests pass' },
    { title: 'Docs', detail: 'later step how', doneWhen: 'later done' },
  ]
  const set = built(setPlan(emptyPlan(), 'P', nodes, 1))
  const running = built(updateNodes(set, [{ id: '2', status: 'in_progress' }], 2))
  const text = formatForModel(running)
  expect(text).toContain('1 [pending] (owner: user) Pay')
  expect(text).toContain('how: card in the vault')
  expect(text).toContain('how: write the parser')
  expect(text).toContain('done when: tests pass')
  expect(text).not.toContain('later step how')
  expect(text).toContain('op "show" with an id')
})

test('show with an id returns that step in full and an unknown id is an error', () => {
  const plan = built(setPlan(emptyPlan(), 'P', [{ title: 'Pay', owner: 'both', detail: 'line one\nline two', doneWhen: 'done' }], 1))
  const out = applyPlanOp(plan, { op: 'show', id: '1' }, 2)
  if ('error' in out) throw new Error(out.error)
  expect(out.text).toContain('owner: both')
  expect(out.text).toContain('How: line one\nline two')
  expect(out.text).toContain('Done when: done')
  expect('error' in applyPlanOp(plan, { op: 'show', id: '7' }, 2)).toBe(true)
})

test('the move op moves a node and Claude cannot mark a user-owned step done through the tool', () => {
  const plan = built(setPlan(emptyPlan(), 'P', [{ title: 'A' }, { title: 'B', owner: 'user' }], 1))
  const moved = applyPlanOp(plan, parsed({ op: 'move', id: '2', index: 0 }), 2)
  if ('error' in moved) throw new Error(moved.error)
  expect(moved.plan.nodes.map(n => n.title)).toEqual(['B', 'A'])
  const refused = applyPlanOp(plan, parsed({ op: 'update', updates: [{ id: '2', status: 'completed' }] }), 2)
  expect(refused).toEqual({ error: 'Error: Step 2 is owned by the user. They mark it done in the workflow builder; wait for them or ask them.' })
})

test('H14: the depth of an add is judged from the plan, so a parent too deep is refused by the plan and a moved node keeps its room', () => {
  const plan = built(setPlan(emptyPlan(), 'P', [{ title: 'A', children: [{ title: 'B', children: [{ title: 'C' }] }] }], 1))
  const parsed = parsePlanInput({ op: 'add', parent: '1.1', nodes: [{ title: 'x', children: [{ title: 'y' }] }] })
  if ('error' in parsed) throw new Error(parsed.error)
  expect(applyPlanOp(plan, parsed.parsed, 2)).toMatchObject({ error: expect.stringContaining('deeper than 3') })
  const atThree = parsePlanInput({ op: 'add', parent: '1.1.1', nodes: [{ title: 'x' }] })
  if ('error' in atThree) throw new Error(atThree.error)
  expect(applyPlanOp(plan, atThree.parsed, 2)).toMatchObject({ error: expect.stringContaining('already at depth 3') })
})

test('H1: the plan tool answer names the step whose work moved when a leaf gains a sub-step', () => {
  const plan = built(setPlan(emptyPlan(), 'P', [{ title: 'Four', detail: 'how' }], 1))
  const parsed = parsePlanInput({ op: 'add', parent: '1', nodes: [{ title: 'Sub' }] })
  if ('error' in parsed) throw new Error(parsed.error)
  const out = applyPlanOp(plan, parsed.parsed, 2)
  expect('text' in out && out.text).toContain("1's own work moved to 1.2")
})
