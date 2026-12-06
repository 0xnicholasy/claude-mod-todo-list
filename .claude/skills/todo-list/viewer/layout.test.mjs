import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dropTargetAt, layoutPlan, MAX_BOX_WIDTH, ownerLabelOf, wheelAction, wrapText } from './layout.mjs'

const measure = text => text.length * 7
const node = (id, parentId, title, extra = {}) => ({ id, parentId, title, status: 'pending', ...extra })
const box = (layout, id) => layout.boxes.find(b => b.id === id)

test('an empty plan gives an empty layout', () => {
  assert.deepEqual(layoutPlan([], measure), { width: 0, height: 0, boxes: [], edges: [], bars: [], gaps: [], kids: {} })
})

test('roots run top to bottom in plan order, joined by an edge each', () => {
  const layout = layoutPlan([node('1', null, 'One'), node('2', null, 'Two'), node('3', null, 'Three')], measure)
  const ys = ['1', '2', '3'].map(id => box(layout, id).y)
  assert.ok(ys[0] < ys[1] && ys[1] < ys[2])
  assert.deepEqual(layout.edges.map(e => [e.from, e.to]), [['1', '2'], ['2', '3']])
  const first = box(layout, '1')
  assert.equal(layout.edges[0].points[0][1], first.y + first.h)
})

test('parallel children share a row without overlapping, between a fork bar and a join bar', () => {
  const layout = layoutPlan(
    [node('1', null, 'Fan out', { parallel: true }), node('1.1', '1', 'Left'), node('1.2', '1', 'Middle'), node('1.3', '1', 'Right')],
    measure,
  )
  const branches = ['1.1', '1.2', '1.3'].map(id => box(layout, id))
  assert.equal(new Set(branches.map(b => b.y)).size, 1)
  for (let i = 1; i < branches.length; i += 1) assert.ok(branches[i].x >= branches[i - 1].x + branches[i - 1].w)
  const fork = layout.bars.find(b => b.kind === 'fork')
  const join = layout.bars.find(b => b.kind === 'join')
  assert.ok(fork.y < branches[0].y && join.y > branches[0].y + branches[0].h)
  for (const bar of [fork, join]) {
    assert.ok(bar.x <= branches[0].x && bar.x + bar.w >= branches[2].x + branches[2].w)
  }
  assert.equal(layout.edges.filter(e => e.from === '1:fork').length, 3)
  assert.equal(layout.edges.filter(e => e.to === '1:join').length, 3)
})

test('a group contains its children, nested groups included, and sequential children stack', () => {
  const layout = layoutPlan(
    [
      node('1', null, 'Outer'),
      node('1.1', '1', 'Inner', { parallel: true }),
      node('1.1.1', '1.1', 'A'),
      node('1.1.2', '1.1', 'B'),
      node('1.2', '1', 'After'),
    ],
    measure,
  )
  const inside = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h
  assert.equal(box(layout, '1').kind, 'group')
  assert.equal(box(layout, '1.1').kind, 'group')
  assert.ok(inside(box(layout, '1'), box(layout, '1.1')))
  assert.ok(inside(box(layout, '1.1'), box(layout, '1.1.1')))
  assert.ok(inside(box(layout, '1'), box(layout, '1.2')))
  assert.ok(box(layout, '1.2').y > box(layout, '1.1').y + box(layout, '1.1').h)
})

test('long titles wrap so no box is wider than the maximum', () => {
  const title = 'a very long step title that must wrap onto several lines to stay inside the box'
  const layout = layoutPlan([node('1', null, title)], measure)
  const only = box(layout, '1')
  assert.ok(only.w <= MAX_BOX_WIDTH)
  assert.ok(only.titleLines.length > 1)
  assert.equal(only.titleLines.join(' '), title)
  assert.ok(wrapText('x'.repeat(100), 100, measure).every(line => measure(line) <= 100))
})

test('an in-progress step is taller by its active form, a blocked one by its note', () => {
  const plain = box(layoutPlan([node('1', null, 'Build')], measure), '1')
  const running = box(layoutPlan([node('1', null, 'Build', { status: 'in_progress', activeForm: 'Building it' })], measure), '1')
  const blocked = box(layoutPlan([node('1', null, 'Build', { status: 'blocked', note: 'needs a key' })], measure), '1')
  assert.ok(running.h > plain.h && blocked.h > plain.h)
})

test('explicit order decides the sibling sequence, in roots and in groups', () => {
  const layout = layoutPlan(
    [node('a', null, 'A', { order: 1 }), node('b', null, 'B', { order: 0 }), node('g', null, 'G', { order: 2 }), node('g1', 'g', 'G1', { order: 1 }), node('g2', 'g', 'G2', { order: 0 })],
    measure,
  )
  assert.deepEqual(layout.kids[''], ['b', 'a', 'g'])
  assert.deepEqual(layout.kids.g, ['g2', 'g1'])
  assert.ok(box(layout, 'b').y < box(layout, 'a').y)
  assert.ok(box(layout, 'g2').y < box(layout, 'g1').y)
})

test('a step owned by the user or shared is taller by a label row and carries the label', () => {
  const layout = layoutPlan([node('1', null, 'Mine', { owner: 'user' }), node('2', null, 'Both', { owner: 'both' }), node('3', null, 'Plain', { owner: 'claude' })], measure)
  assert.equal(box(layout, '1').ownerLabel, 'You')
  assert.equal(box(layout, '2').ownerLabel, 'You + Claude')
  assert.equal(box(layout, '3').ownerLabel, '')
  assert.ok(box(layout, '1').h > box(layout, '3').h)
  assert.equal(ownerLabelOf({}), '')
})

test('sibling gaps: one more slot than children, horizontal when stacked and vertical in a parallel row', () => {
  const layout = layoutPlan(
    [node('1', null, 'One'), node('2', null, 'Two', { parallel: true }), node('2.1', '2', 'A'), node('2.2', '2', 'B')],
    measure,
  )
  const root = layout.gaps.filter(g => g.parentId === null)
  assert.deepEqual(root.map(g => [g.index, g.kind]), [[0, 'h'], [1, 'h'], [2, 'h']])
  assert.ok(root[0].y < box(layout, '1').y && root[1].y > box(layout, '1').y + box(layout, '1').h && root[1].y < box(layout, '2').y)
  const row = layout.gaps.filter(g => g.parentId === '2')
  assert.deepEqual(row.map(g => [g.index, g.kind]), [[0, 'v'], [1, 'v'], [2, 'v']])
  const a = box(layout, '2.1')
  const b = box(layout, '2.2')
  assert.ok(row[0].x < a.x && row[1].x > a.x + a.w && row[1].x < b.x && row[2].x > b.x + b.w)
})

test('a drop point picks the nearest gap, never inside the dragged step, and nothing when far', () => {
  const nodes = [node('1', null, 'One'), node('2', null, 'Two'), node('2.1', '2', 'Inner'), node('3', null, 'Three')]
  const layout = layoutPlan(nodes, measure)
  const three = box(layout, '3')
  const above = dropTargetAt(layout, nodes, '1', three.x + three.w / 2, three.y - 5)
  assert.deepEqual([above.parentId, above.slot], [null, 2])
  const inner = box(layout, '2.1')
  const into = dropTargetAt(layout, nodes, '1', inner.x + inner.w / 2, inner.y + inner.h + 6)
  assert.deepEqual([into.parentId, into.slot], ['2', 1])
  // Dragging the group itself never targets a slot inside it.
  const own = dropTargetAt(layout, nodes, '2', inner.x + inner.w / 2, inner.y + inner.h + 6)
  assert.notEqual(own?.parentId, '2')
  assert.equal(dropTargetAt(layout, nodes, '1', 5000, 5000), null)
})

test('a sideways wheel pans the canvas, a vertical wheel or a pinch zooms', () => {
  const wheel = extra => wheelAction({ deltaX: 0, deltaY: 0, deltaMode: 0, shiftKey: false, ctrlKey: false, ...extra })
  // Horizontal wheel or trackpad swipe to the right moves the content left.
  assert.deepEqual(wheel({ deltaX: 40, deltaY: 3 }), { kind: 'pan', dx: -40 })
  // Shift with a plain wheel: macOS reports deltaX, other systems keep deltaY.
  assert.deepEqual(wheel({ deltaX: 100, shiftKey: true }), { kind: 'pan', dx: -100 })
  assert.deepEqual(wheel({ deltaY: 100, shiftKey: true }), { kind: 'pan', dx: -100 })
  // Firefox mouse wheels report lines.
  assert.deepEqual(wheel({ deltaY: 3, deltaMode: 1, shiftKey: true }), { kind: 'pan', dx: -48 })
  const zoomOut = wheel({ deltaY: 100 })
  assert.equal(zoomOut.kind, 'zoom')
  assert.ok(zoomOut.factor < 1)
  // Zoom keeps the raw delta, so a Firefox line tick zooms as gently as it did before panning existed.
  assert.equal(wheel({ deltaY: 3, deltaMode: 1 }).factor, Math.exp(-3 * 0.0015))
  assert.deepEqual(wheel({}), { kind: 'none' })
  const pinch = wheel({ deltaX: 5, deltaY: -10, ctrlKey: true })
  assert.equal(pinch.kind, 'zoom')
  assert.ok(pinch.factor > 1)
})
