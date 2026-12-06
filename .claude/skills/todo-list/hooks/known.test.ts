import { expect, test } from 'claude-code/testing'
import { fingerprint, needsTree, shouldSendPlan } from './known'
import { emptyPlan, setPlan, updateNodes } from './plan'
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
