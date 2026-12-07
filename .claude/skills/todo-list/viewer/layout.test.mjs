import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dropTargetAt, edgePath, layoutPlan, MAX_BOX_WIDTH, ownerLabelOf, planOrder, wheelAction, wrapText } from './layout.mjs'

const measure = text => text.length * 7
const node = (id, parentId, title, extra = {}) => ({ id, parentId, title, status: 'pending', ...extra })
const box = (layout, id) => layout.boxes.find(b => b.id === id)

test('an empty plan gives an empty layout', () => {
  assert.deepEqual(layoutPlan([], measure), { width: 0, height: 0, boxes: [], edges: [], bars: [], gaps: [], kids: {}, breaks: '' })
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

// The plan in the reported screenshot: four steps (one the user's), a five-step group and a three-step group.
const longPlan = () => [
  node('1', null, 'Read current structure'),
  node('2', null, 'Research top creators production and structure'),
  node('3', null, 'Write proposal'),
  node('4', null, 'Get approval before editing config and playbook', { owner: 'user' }),
  node('5', null, 'Apply approved items'),
  ...['a', 'b', 'c', 'd', 'e'].map(k => node(`5${k}`, '5', `Edit item ${k} with a title long enough to wrap onto two lines`)),
  node('6', null, 'Remake under the new structure'),
  ...['a', 'b', 'c'].map(k => node(`6${k}`, '6', `Remake step ${k}`)),
]
const DESKTOP = { width: 1200, height: 760 }
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const stepsOf = layout => layout.boxes.filter(b => b.kind === 'step')

test('a long plan wraps into columns on a wide canvas and fits it better than one column', () => {
  const single = layoutPlan(longPlan(), measure)
  const wrapped = layoutPlan(longPlan(), measure, DESKTOP)
  assert.equal(single.breaks, '')
  assert.notEqual(wrapped.breaks, '')
  const fit = layout => Math.min(1, DESKTOP.width / layout.width, DESKTOP.height / layout.height)
  assert.ok(fit(wrapped) > fit(single))
  assert.ok(wrapped.width > single.width && wrapped.height < single.height)
  const steps = stepsOf(wrapped)
  for (let i = 0; i < steps.length; i += 1) for (let j = i + 1; j < steps.length; j += 1) assert.ok(!overlaps(steps[i], steps[j]), `${steps[i].id} overlaps ${steps[j].id}`)
  for (const b of wrapped.boxes) assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= wrapped.width && b.y + b.h <= wrapped.height)
  assert.equal(new Set(['1', '2', '3', '4'].map(id => box(wrapped, id).w)).size, 1, 'steps of one column share a width')
  const group = box(wrapped, '5')
  for (const k of ['a', 'b', 'c', 'd', 'e']) {
    const child = box(wrapped, `5${k}`)
    assert.ok(child.x >= group.x && child.y >= group.y && child.x + child.w <= group.x + group.w && child.y + child.h <= group.y + group.h)
  }
})

test('the connector between two columns is axis-aligned, misses every step and ends straight down into the next', () => {
  const layout = layoutPlan(longPlan(), measure, DESKTOP)
  const bent = layout.edges.filter(edge => edge.points.length > 2)
  assert.ok(bent.length > 0)
  for (const edge of bent) {
    edge.points.slice(1).forEach(([x, y], at) => {
      const [px, py] = edge.points[at]
      assert.ok(x === px || y === py, 'segment is not axis-aligned')
    })
    const target = box(layout, edge.to)
    const [[lx, ly], [ex, ey]] = edge.points.slice(-2)
    assert.equal(ex, lx)
    assert.equal(ey, target.y)
    assert.ok(ey - ly >= 10)
    const middle = edge.points.slice(1, -1)
    for (let at = 1; at < middle.length; at += 1) {
      const [ax, ay] = middle[at - 1]
      const [bx, by] = middle[at]
      const seg = { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax) || 0.1, h: Math.abs(by - ay) || 0.1 }
      for (const step of stepsOf(layout)) assert.ok(!overlaps(seg, step), `edge ${edge.from}>${edge.to} crosses ${step.id}`)
    }
  }
})

test('a plan that fits at full size, or a narrow canvas, stays one column', () => {
  const short = [node('1', null, 'One'), node('2', null, 'Two'), node('3', null, 'Three'), node('4', null, 'Four'), node('5', null, 'Five')]
  assert.equal(layoutPlan(short, measure, DESKTOP).breaks, '')
  assert.equal(layoutPlan(longPlan(), measure, { width: 330, height: 780 }).breaks, '')
})

test('a step that starts or blocks does not move the column breaks', () => {
  const before = layoutPlan(longPlan(), measure, DESKTOP)
  const nodes = longPlan().map(n => (n.id === '2' ? { ...n, status: 'in_progress', activeForm: 'Researching the top creators and how they structure their videos' } : n))
  const after = layoutPlan(nodes, measure, DESKTOP)
  assert.equal(after.breaks, before.breaks)
  assert.ok(box(after, '2').h > box(before, '2').h)
})

test('the slot at a column break is reachable from under one column and over the next', () => {
  const nodes = longPlan()
  const layout = layoutPlan(nodes, measure, DESKTOP)
  const edge = layout.edges.find(e => e.points.length > 2)
  const from = box(layout, edge.from)
  const to = box(layout, edge.to)
  const parent = nodes.find(n => n.id === edge.to).parentId
  const index = layout.kids[parent ?? ''].indexOf(edge.to)
  const under = dropTargetAt(layout, nodes, '\u0000none', from.x + from.w / 2, from.y + from.h + 10)
  const over = dropTargetAt(layout, nodes, '\u0000none', to.x + to.w / 2, to.y - 10)
  assert.deepEqual([under.parentId, under.slot], [parent, index])
  assert.deepEqual([over.parentId, over.slot], [parent, index])
})

test('plan order walks groups before their children, and an edge path rounds its bends', () => {
  assert.deepEqual(planOrder(layoutPlan(longPlan(), measure, DESKTOP)), ['1', '2', '3', '4', '5', '5a', '5b', '5c', '5d', '5e', '6', '6a', '6b', '6c'])
  assert.equal(edgePath([[0, 0], [0, 40]]), 'M0 0 L0 40')
  assert.equal(edgePath([[0, 0], [0, 40], [40, 40]]), 'M0 0 L0 30 Q0 40 10 40 L40 40')
  assert.equal(edgePath([[0, 0], [0, 6], [40, 6]]), 'M0 0 L0 3 Q0 6 3 6 L40 6')
})
