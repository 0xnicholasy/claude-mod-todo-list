import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutChain } from './chain-layout.mjs'

const measure = text => text.length * 7
const todo = (id, needs = [], extra = {}) => ({ id, title: `Todo ${id}`, needs, needsAll: false, ...extra })
const box = (layout, id) => layout.boxes.find(b => b.id === id)
const rank = (layout, id) => [...new Set(layout.boxes.map(b => b.y))].sort((a, b) => a - b).indexOf(box(layout, id).y)

test('no todos and one todo lay out without throwing', () => {
  assert.deepEqual(layoutChain([], measure), { boxes: [], edges: [], width: 0, height: 0, ranks: 0 })
  const one = layoutChain([todo('T01')], measure)
  assert.equal(one.boxes.length, 1)
  assert.equal(one.ranks, 1)
  assert.equal(one.edges.length, 0)
})

test('ranks run top to bottom along the longest path over needs', () => {
  const layout = layoutChain([todo('T01'), todo('T02', ['T01']), todo('T03', ['T01']), todo('T04', ['T02', 'T03']), todo('T05', ['T01', 'T04'])], measure)
  assert.deepEqual(['T01', 'T02', 'T03', 'T04', 'T05'].map(id => rank(layout, id)), [0, 1, 1, 2, 3])
  assert.equal(layout.ranks, 4)
  assert.equal(layout.edges.length, 6)
})

test('a needsAll todo lands in the last rank and takes edges from the todos nothing needs', () => {
  const layout = layoutChain([todo('T01'), todo('T02', ['T01']), todo('T03'), todo('TZZ', ['T01', 'T02', 'T03'], { needsAll: true })], measure)
  assert.equal(rank(layout, 'TZZ'), 2)
  assert.deepEqual(layout.edges.filter(e => e.to === 'TZZ').map(e => e.from).sort(), ['T02', 'T03'])
})

test('an edge leaves the bottom of the needed todo and enters the top of the one that needs it', () => {
  const layout = layoutChain([todo('T01'), todo('T02', ['T01']), todo('T03', ['T01']), todo('T04', ['T02', 'T03'])], measure)
  for (const edge of layout.edges) {
    const from = box(layout, edge.from)
    const to = box(layout, edge.to)
    assert.deepEqual(edge.points[0], [from.x + from.w / 2, from.y + from.h])
    assert.deepEqual(edge.points.at(-1), [to.x + to.w / 2, to.y])
    assert.ok(to.y > from.y + from.h)
  }
  // T02 and T03 share a rank side by side, with T04 centred under them.
  assert.equal(box(layout, 'T02').y, box(layout, 'T03').y)
  const t04 = box(layout, 'T04')
  assert.equal(t04.x + t04.w / 2, (box(layout, 'T02').x + box(layout, 'T03').x + t04.w) / 2)
})

test('a cycle does not hang and the closing edge is flagged', () => {
  const layout = layoutChain([todo('A', ['C']), todo('B', ['A']), todo('C', ['B'])], measure)
  assert.equal(layout.boxes.length, 3)
  assert.equal(layout.edges.filter(e => e.back === true).length, 1)
  const self = layoutChain([todo('A', ['A'])], measure)
  assert.equal(self.edges.length, 0)
})

test('a back edge between ranks runs around the boxes instead of through them', () => {
  const layout = layoutChain([todo('A', ['B']), todo('B', ['C']), todo('C', ['A']), todo('D', ['A'])], measure)
  const backs = layout.edges.filter(e => e.back === true)
  assert.ok(backs.some(e => rank(layout, e.from) !== rank(layout, e.to)))
  for (const edge of backs) {
    const others = layout.boxes.filter(b => b.id !== edge.from && b.id !== edge.to)
    for (let i = 1; i < edge.points.length; i += 1) {
      const [ax, ay] = edge.points[i - 1]
      const [bx, by] = edge.points[i]
      const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)]
      for (const b of others) assert.ok(x1 < b.x || x0 > b.x + b.w || y1 < b.y || y0 > b.y + b.h, `${edge.from}>${edge.to} crosses ${b.id}`)
    }
    assert.ok(edge.points.every(([x]) => x <= layout.width))
  }
})

test('unknown needs are ignored', () => {
  const layout = layoutChain([todo('T01', ['T99']), todo('T02', ['T01', 'NOPE'])], measure)
  assert.equal(layout.edges.length, 1)
  assert.equal(rank(layout, 'T02'), 1)
})

test('long titles wrap to at most two lines and todos side by side in a rank do not overlap', () => {
  const long = 'word '.repeat(60)
  const layout = layoutChain([todo('T01', [], { title: long }), todo('T02', [], { title: long })], measure)
  assert.ok(layout.boxes.every(b => b.lines.length <= 2))
  const [a, b] = layout.boxes
  assert.equal(a.y, b.y)
  assert.ok(b.x >= a.x + a.w)
  assert.ok(layout.boxes.every(b => b.x + b.w <= layout.width && b.y + b.h <= layout.height))
})

test('150 todos lay out quickly', () => {
  const todos = Array.from({ length: 150 }, (_, i) => todo(`T${i}`, i === 0 ? [] : [`T${i - 1}`, `T${Math.floor(i / 2)}`]))
  const start = performance.now()
  const layout = layoutChain(todos, measure)
  assert.ok(performance.now() - start < 100)
  assert.equal(layout.boxes.length, 150)
  assert.equal(layout.ranks, 150)
})
