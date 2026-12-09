import { expect, test } from 'claude-code/testing'
import { approvalRequired, approvePlan, awaitingApproval, commit as commitRule, DEFAULT_APPROVAL_RULE, needsApproval, STALE_REV_TEXT } from './approval'
import type { ApprovalRule } from './approval'
import { addNodes, emptyPlan, moveNode, removeNode, setPlan, updateNodes } from './plan'
import type { NodeUpdate, Plan, PlanResult } from './plan'

// Most tests below are about the draft and approved mechanics, so they run with a rule under which every plan waits.
const ALWAYS: ApprovalRule = { ...DEFAULT_APPROVAL_RULE, minSteps: 0 }
const commit = (prev: Plan, next: Plan, actor: 'claude' | 'user', now: number, rule: ApprovalRule = ALWAYS): Plan => commitRule(prev, next, actor, now, rule)

const ok = (r: PlanResult): Plan => {
  if ('error' in r) throw new Error(r.error)

  return r.plan
}

// A plan Claude wrote and the user approved.
const approved = (): Plan => {
  const drafted = commit(emptyPlan(), ok(setPlan(emptyPlan(), 'P', [{ title: 'One' }, { title: 'Two' }], 1)), 'claude', 1)
  const done = approvePlan(drafted, drafted.rev, 2)
  if ('error' in done) throw new Error(done.error)

  return done.plan
}
const change = (plan: Plan, updates: NodeUpdate[], actor: 'claude' | 'user'): Plan =>
  commit(plan, ok(updateNodes(plan, updates, 5, actor)), actor, 5)

test('approval is required only with the option, the session switch and a person at the session', () => {
  const on = { config: true, session: true, interactive: true }
  expect(approvalRequired(on)).toBe(true)
  expect(approvalRequired({ ...on, config: false })).toBe(false)
  expect(approvalRequired({ ...on, session: false })).toBe(false)
  expect(approvalRequired({ ...on, interactive: false })).toBe(false)
})

test('a plan written by Claude is a draft with rev 1, and approval fixes the approved rev', () => {
  const draft = commit(emptyPlan(), ok(setPlan(emptyPlan(), 'P', [{ title: 'One' }], 1)), 'claude', 1)
  expect(draft.rev).toBe(1)
  expect(draft.approval.state).toBe('draft')
  expect(awaitingApproval(draft, true)).toBe(true)
  expect(awaitingApproval(draft, false)).toBe(false)
  const done = approved()
  expect(done.approval).toEqual({ state: 'approved', approvedRev: 1, approvedAt: 2 })
  expect(awaitingApproval(done, true)).toBe(false)
})

test('a title change by Claude on an approved plan makes it a draft, a status or note change does not', () => {
  const plan = approved()
  const progress = change(plan, [{ id: '1', status: 'in_progress', note: 'going' }], 'claude')
  expect(progress.approval.state).toBe('approved')
  expect(progress.rev).toBe(plan.rev + 1)
  const renamed = change(plan, [{ id: '1', title: 'One, redone' }], 'claude')
  expect(renamed.approval.state).toBe('draft')
  expect(change(plan, [{ id: '1', detail: 'new how' }], 'claude').approval.state).toBe('draft')
  expect(change(plan, [{ id: '1', owner: 'user' }], 'claude').approval.state).toBe('draft')
})

test('a change by the user never changes the approval state', () => {
  const plan = approved()
  expect(change(plan, [{ id: '1', title: 'Mine' }], 'user').approval).toEqual(plan.approval)
  const draft = change(plan, [{ id: '1', title: 'Claude again' }], 'claude')
  expect(change(draft, [{ id: '1', title: 'Mine' }], 'user').approval.state).toBe('draft')
})

test('a step Claude adds or removes through a mirror is a change, a mirror that only moves statuses is not', () => {
  const plan = approved()
  const withTodo: Plan = { ...plan, nodes: [...plan.nodes, { id: '3', parentId: null, title: 'Doc', status: 'pending', source: 'todo', updatedAt: 1 }] }
  const added = commit(plan, withTodo, 'claude', 3)
  // Adding keeps an approved plan approved (the new step is marked); removing a step voids it.
  expect(added.approval.state).toBe('approved')
  expect(added.nodes.find(n => n.source === 'todo')?.addedAfterApproval).toBe(true)
  expect(commit(added, { ...added, nodes: added.nodes.filter(n => n.source !== 'todo') }, 'claude', 4).approval.state).toBe('draft')
  const again: Plan = { ...added, approval: { state: 'approved', approvedRev: added.rev, approvedAt: 3 } }
  const reMirrored: Plan = {
    ...again,
    nodes: again.nodes.map(n => (n.source === 'todo' ? { ...n, id: '9', status: 'completed' as const } : n)),
  }
  expect(commit(again, reMirrored, 'claude', 5).approval.state).toBe('approved')
})

test('a stale rev is rejected and the plan stays as it was', () => {
  const plan = commit(emptyPlan(), ok(setPlan(emptyPlan(), 'P', [{ title: 'One' }], 1)), 'claude', 1)
  const moved = change(plan, [{ id: '1', title: 'Changed' }], 'claude')
  const result = approvePlan(moved, plan.rev, 9)
  expect(result).toEqual({ error: STALE_REV_TEXT })
  expect(moved.approval.state).toBe('draft')
})

test('a change that alters nothing returns the same plan and does not bump rev', () => {
  const plan = approved()
  expect(commit(plan, { ...plan, nodes: plan.nodes.map(n => ({ ...n, updatedAt: 99 })) }, 'claude', 9)).toBe(plan)
})

// ---- review fixes H7, H8, H11 ----------------------------------------------------------------

test('H7: approving the revision the user looked at works after their own edits, not after a Claude change', () => {
  const plan = approved()
  const draft = change(plan, [{ id: '1', title: 'Claude again' }], 'claude')
  const looked = draft.rev
  const edited = change(draft, [{ id: '2', title: 'Mine' }], 'user')
  const done = approvePlan(edited, looked, 5)
  expect('plan' in done && done.plan.approval.state).toBe('approved')
  const claudeAgain = change(edited, [{ id: '1', title: 'Claude once more' }], 'claude')
  expect(approvePlan(claudeAgain, looked, 6)).toEqual({ error: STALE_REV_TEXT })
  expect(approvePlan(edited, edited.rev + 1, 6)).toEqual({ error: STALE_REV_TEXT })
})

test('H8: after approval Claude adding steps keeps the approval and marks them; changing or removing one voids it', () => {
  const plan = approved()
  const next = ok(addNodes(plan, null, [{ title: 'Extra' }], 3))
  const added = commit(plan, next, 'claude', 3)
  expect(added.approval.state).toBe('approved')
  expect(added.nodes.find(n => n.title === 'Extra')?.addedAfterApproval).toBe(true)
  expect(added.nodes.find(n => n.title === 'One')?.addedAfterApproval).toBeUndefined()
  expect(change(added, [{ id: '1', doneWhen: 'x' }], 'claude').approval.state).toBe('draft')
  expect(commit(added, ok(removeNode(added, '1', 4)), 'claude', 4).approval.state).toBe('draft')
  expect(commit(added, ok(moveNode(added, '1', null, 5, 4)), 'claude', 4).approval.state).toBe('draft')
  // A later approval clears the marks.
  const re = change(added, [{ id: '1', title: 'Changed' }], 'claude')
  const signed = approvePlan(re, re.rev, 9)
  expect('plan' in signed && signed.plan.nodes.some(n => n.addedAfterApproval === true)).toBe(false)
})

test('H8: adding a sub-step under a step with work keeps the approval (the split moves its work)', () => {
  const plan = commit(emptyPlan(), ok(setPlan(emptyPlan(), 'P', [{ title: 'One', detail: 'how' }], 1)), 'claude', 1)
  const signed = approvePlan(plan, plan.rev, 2)
  if ('error' in signed) throw new Error(signed.error)
  const next = ok(addNodes(signed.plan, '1', [{ title: 'Sub' }], 3))
  expect(commit(signed.plan, next, 'claude', 3).approval.state).toBe('approved')
})

test('H8: rewriting a step own work while adding a sub-step under it voids the approval', () => {
  const plan = commit(emptyPlan(), ok(setPlan(emptyPlan(), 'P', [{ title: 'One', detail: 'safe how', owner: 'user' }], 1)), 'claude', 1)
  const signed = approvePlan(plan, plan.rev, 2)
  if ('error' in signed) throw new Error(signed.error)
  const base = signed.plan
  const one = base.nodes.find(n => n.id === '1')
  if (one === undefined) throw new Error('no step 1')
  const sub = { id: '1.1', parentId: '1', title: 'Sub', status: 'pending' as const, source: 'plan' as const, order: 0, updatedAt: 3 }
  // The group keeps work, but different work.
  const rewritten = { ...base, nodes: [{ ...one, detail: 'DIFFERENT how', owner: 'claude' as const }, sub] }
  expect(commit(base, rewritten, 'claude', 3).approval.state).toBe('draft')
  // The work is cleared from the group but the new first sub-step carries other work.
  const { detail: _d, owner: _o, ...bare } = one
  const moved = { ...base, nodes: [bare, { ...sub, title: 'One', detail: 'DIFFERENT how', owner: 'user' as const }] }
  expect(commit(base, moved, 'claude', 3).approval.state).toBe('draft')
  // A real split moves the same work into a new first sub-step with the same title.
  const split = { ...base, nodes: [bare, { ...sub, title: 'One', detail: 'safe how', owner: 'user' as const }] }
  expect(commit(base, split, 'claude', 3).approval.state).toBe('approved')
})

test('H8: a set after approval voids it', () => {
  const plan = approved()
  expect(commit(plan, ok(setPlan(plan, 'Other', [{ title: 'New' }], 3)), 'claude', 3).approval.state).toBe('draft')
})

test('H11: a plan read from an older atom without approval counts as not awaiting', () => {
  const { approval: _gone, ...old } = approved()
  expect(awaitingApproval(old as Plan, true)).toBe(false)
  expect(commit(old as Plan, { ...(old as Plan), title: 'Renamed' }, 'claude', 3).approval.state).toBe('draft')
})

const emptyBy = (plan: Plan, actor: 'claude' | 'user', now: number): Plan =>
  plan.nodes.reduce((p, n) => (p.nodes.some(x => x.id === n.id) ? commit(p, ok(removeNode(p, n.id, now, actor)), actor, now) : p), plan)

test('Claude emptying a draft keeps it a draft that still needs approval; only the user can reset it', () => {
  const draft = commit(emptyPlan(), ok(setPlan(emptyPlan(), 'P', [{ title: 'One' }], 1)), 'claude', 1)
  expect(draft.approval.state).toBe('draft')
  const emptied = emptyBy(draft, 'claude', 2)
  expect(emptied.nodes).toHaveLength(0)
  expect(emptied.approval.state).toBe('draft')
  expect(awaitingApproval(emptied, true)).toBe(true)
  // The next plan Claude writes is still a draft.
  const again = commit(emptied, ok(setPlan(emptied, 'Q', [{ title: 'Two' }], 3)), 'claude', 3)
  expect(again.approval.state).toBe('draft')
  // The user emptying the plan in the builder clears the need for approval.
  const cleared = emptyBy(draft, 'user', 4)
  expect(cleared.approval.state).toBe('none')
  expect(awaitingApproval(cleared, true)).toBe(false)
})

test('Claude emptying an approved plan and writing a new one lands in draft', () => {
  const emptied = emptyBy(approved(), 'claude', 6)
  expect(emptied.nodes).toHaveLength(0)
  const next = commit(emptied, ok(setPlan(emptied, 'N', [{ title: 'Other' }], 7)), 'claude', 7)
  expect(next.approval.state).toBe('draft')
  expect(awaitingApproval(next, true)).toBe(true)
})

// ---- the approval rule ----------------------------------------------------------------------

const flat = (n: number): Plan => ok(setPlan(emptyPlan(), 'P', Array.from({ length: n }, (_, i) => ({ title: `S${i + 1}` })), 1))
const claudeWrites = (next: Plan, rule: ApprovalRule = DEFAULT_APPROVAL_RULE, prev: Plan = emptyPlan()): Plan => commit(prev, next, 'claude', 1, rule)

const STRICT: ApprovalRule = { minSteps: 10, nested: true, parallel: true, userSteps: true }

test('9 flat steps are approved by the default rule, 10 wait', () => {
  const small = claudeWrites(flat(9))
  expect(small.approval).toEqual({ state: 'approved', approvedRev: 1, approvedAt: 1, auto: true })
  expect(awaitingApproval(small, true)).toBe(false)
  expect(claudeWrites(flat(10)).approval.state).toBe('draft')
  expect(needsApproval(flat(4), DEFAULT_APPROVAL_RULE)).toBe(false)
})

test('a nested, parallel or user-owned step waits only when its condition is on, and each can be switched off', () => {
  const nested = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', children: [{ title: 'A1' }] }], 1))
  const parallel = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', parallel: true, children: [{ title: 'A1' }] }], 1))
  const owned = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', owner: 'user' }], 1))
  const both = ok(setPlan(emptyPlan(), 'P', [{ title: 'A', owner: 'both' }], 1))
  for (const p of [nested, parallel, owned, both]) expect(claudeWrites(p).approval.state).toBe('approved')
  for (const p of [nested, parallel, owned, both]) expect(claudeWrites(p, STRICT).approval.state).toBe('draft')
  expect(needsApproval(nested, { ...STRICT, nested: false })).toBe(false)
  // A parallel step needs children, so the nested condition is off too when this one is isolated.
  expect(needsApproval(parallel, { ...STRICT, nested: false })).toBe(true)
  expect(needsApproval(parallel, { ...STRICT, nested: false, parallel: false })).toBe(false)
  expect(needsApproval(owned, { ...STRICT, userSteps: false })).toBe(false)
  expect(needsApproval(both, { ...STRICT, userSteps: false })).toBe(false)
  expect(claudeWrites(owned, { ...STRICT, userSteps: false }).approval.state).toBe('approved')
})

test('minSteps 0 and 1 make every plan wait, and an empty plan never needs approval', () => {
  expect(needsApproval(flat(1), { ...DEFAULT_APPROVAL_RULE, minSteps: 0 })).toBe(true)
  expect(needsApproval(flat(1), { ...DEFAULT_APPROVAL_RULE, minSteps: 1 })).toBe(true)
  expect(needsApproval(emptyPlan(), { ...DEFAULT_APPROVAL_RULE, minSteps: 0 })).toBe(false)
})

test('minSteps counts work steps: group headings do not count, so 3 groups of 3 (12 nodes) is auto-approved and 10 work steps waits', () => {
  const group = (n: number) => ({ title: `G${n}`, parallel: true, children: [1, 2, 3].map(i => ({ title: `G${n}.${i}` })) })
  const grouped = ok(setPlan(emptyPlan(), 'P', [group(1), group(2), group(3)], 1))
  expect(grouped.nodes.length).toBe(12)
  expect(claudeWrites(grouped).approval).toEqual({ state: 'approved', approvedRev: 1, approvedAt: 1, auto: true })
  const ten = ok(setPlan(emptyPlan(), 'P', [group(1), group(2), group(3), { title: 'Last' }], 1))
  expect(claudeWrites(ten).approval.state).toBe('draft')
})

test('mirrored TodoWrite and Task steps are flat work steps that count toward minSteps, but not toward nesting, parallel or owners', () => {
  const base = flat(2)
  const mirror = (count: number) => ({
    ...base,
    nodes: [
      ...base.nodes,
      ...Array.from({ length: count }, (_, i) => ({ ...base.nodes[0]!, id: `m${i}`, title: `M${i}`, source: 'todo' as const, parentId: null, parallel: true, owner: 'user' as const })),
    ],
  })
  const rule = { ...STRICT, minSteps: 5 }
  expect(needsApproval(mirror(2), rule)).toBe(false)
  expect(needsApproval(mirror(3), rule)).toBe(true)
  expect(needsApproval(mirror(7), DEFAULT_APPROVAL_RULE)).toBe(false)
  expect(needsApproval(mirror(8), DEFAULT_APPROVAL_RULE)).toBe(true)
})

test('an auto-approved plan stays so through small changes and becomes a draft when an add grows it past the rule', () => {
  const auto = claudeWrites(flat(8))
  const renamed = commit(auto, ok(updateNodes(auto, [{ id: '1', title: 'Renamed' }], 2, 'claude')), 'claude', 2, DEFAULT_APPROVAL_RULE)
  expect(renamed.approval).toEqual({ state: 'approved', approvedRev: 2, approvedAt: 2, auto: true })
  const nine = commit(renamed, ok(addNodes(renamed, null, [{ title: 'S9' }], 3)), 'claude', 3, DEFAULT_APPROVAL_RULE)
  expect(nine.approval.state).toBe('approved')
  const ten = commit(nine, ok(addNodes(nine, null, [{ title: 'S10' }], 4)), 'claude', 4, DEFAULT_APPROVAL_RULE)
  expect(ten.approval.state).toBe('draft')
  expect(ten.approval.auto).toBeUndefined()
})

test('a plan the user approved keeps pure adds, and a content change that leaves it small is approved by the rule again', () => {
  const drafted = claudeWrites(flat(10))
  const done = approvePlan(drafted, drafted.rev, 2)
  if ('error' in done) throw new Error(done.error)
  const mine = done.plan
  expect(mine.approval.auto).toBeUndefined()
  const added = commit(mine, ok(addNodes(mine, null, [{ title: 'S11' }], 3)), 'claude', 3, DEFAULT_APPROVAL_RULE)
  expect(added.approval).toEqual(mine.approval)
  expect(added.nodes.some(n => n.addedAfterApproval === true)).toBe(true)
  const shrunk = commit(mine, ok(setPlan(mine, 'P', [{ title: 'One' }], 4)), 'claude', 4, DEFAULT_APPROVAL_RULE)
  expect(shrunk.approval).toEqual({ state: 'approved', approvedRev: shrunk.rev, approvedAt: 4, auto: true })
  const bigger = commit(mine, ok(updateNodes(mine, [{ id: '1', title: 'Changed' }], 5, 'claude')), 'claude', 5, DEFAULT_APPROVAL_RULE)
  expect(bigger.approval.state).toBe('draft')
})
