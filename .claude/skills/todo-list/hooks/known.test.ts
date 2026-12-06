import { expect, test } from 'claude-code/testing'
import { fingerprint, needsTree, shouldSendPlan } from './known'
import { emptyPlan, setPlan, updateNodes } from './plan'
import { formatForModel } from './plan-tool'
import type { Plan } from './plan'

const built = (r: ReturnType<typeof setPlan>): Plan => {
  if ('error' in r) throw new Error(r.error)

  return r.plan
}
const base = built(setPlan(emptyPlan(), 'T', [{ title: 'A', detail: 'how' }, { title: 'B' }], 1))

test('fingerprint is stable for the same text and differs for other text', () => {
  expect(fingerprint('plan one')).toBe(fingerprint('plan one'))
  expect(fingerprint('plan one')).not.toBe(fingerprint('plan two'))
})

test('shouldSendPlan sends when nothing was recorded or the text changed, and stays quiet when it matches', () => {
  const print = fingerprint('tree')
  expect(shouldSendPlan(print, null)).toBe(true)
  expect(shouldSendPlan(print, fingerprint('older tree'))).toBe(true)
  expect(shouldSendPlan(print, print)).toBe(false)
})

test('needsTree is false for status and title edits and true for added, removed, moved or re-worded steps', () => {
  const status = built(updateNodes(base, [{ id: '1', status: 'in_progress', title: 'A2' }], 2))
  expect(needsTree(base, status)).toBe(false)
  const how = built(updateNodes(base, [{ id: '1', detail: 'other' }], 2))
  expect(needsTree(base, how)).toBe(true)
  expect(needsTree(base, { ...base, nodes: base.nodes.slice(0, 1) })).toBe(true)
  expect(needsTree(base, { ...base, nodes: [...base.nodes].reverse() })).toBe(true)
})

test('needsTree is true for a changed note, a title longer than the change list quotes, and another current step', () => {
  const note = built(updateNodes(base, [{ id: '1', status: 'blocked', note: 'waiting' }], 2))
  expect(needsTree(base, built(updateNodes(note, [{ id: '1', note: 'other reason' }], 3)))).toBe(true)
  expect(needsTree(base, built(updateNodes(base, [{ id: '1', title: 'x'.repeat(61) }], 2)))).toBe(true)
  expect(needsTree(base, built(updateNodes(base, [{ id: '1', status: 'completed' }], 2)))).toBe(true)
})

const nested = (): Plan =>
  built(
    setPlan(
      emptyPlan(),
      'T',
      [{ title: 'G1', children: [{ title: 'A' }, { title: 'B' }] }, { title: 'G2', children: [{ title: 'C' }] }],
      1,
    ),
  )

test('needsTree is true when a viewer edit reopens a step inside a finished subtree the model sees as one line', () => {
  const done = built(updateNodes(nested(), [{ id: '1.1', status: 'completed' }, { id: '1.2', status: 'completed' }, { id: '2.1', status: 'in_progress' }], 2))
  const reopened = built(updateNodes(done, [{ id: '1.2', status: 'pending' }], 3))
  expect(formatForModel(done)).toContain('(2 finished sub-steps hidden')
  expect(needsTree(done, reopened)).toBe(true)
})

test('needsTree stays false for a status edit of a listed step when the current step and the listed steps do not change', () => {
  const running = built(updateNodes(nested(), [{ id: '1.1', status: 'in_progress' }], 2))
  expect(needsTree(running, built(updateNodes(running, [{ id: '1.2', status: 'blocked' }], 3)))).toBe(false)
})

test('needsTree is true for a plan title longer than the change list quotes and false for a short one', () => {
  expect(needsTree(base, { ...base, title: 'x'.repeat(61) })).toBe(true)
  expect(needsTree(base, { ...base, title: 'Short' })).toBe(false)
})
