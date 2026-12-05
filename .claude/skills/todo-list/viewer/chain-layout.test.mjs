import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BOX_WIDTH, layoutChain } from './chain-layout.mjs'

const measure = text => text.length * 7
const todo = (id, needs = [], extra = {}) => ({ id, title: `Todo ${id}`, needs, needsAll: false, ...extra })
const box = (layout, id) => layout.boxes.find(b => b.id === id)
const col = (layout, id) => Math.round((box(layout, id).x - 32) / (BOX_WIDTH + 72))

test('no todos and one todo lay out without throwing', () => {
  assert.deepEqual(layoutChain([], measure), { boxes: [], edges: [], width: 0, height: 0, columns: 0 })
  const one = layoutChain([todo('T01')], measure)
  assert.equal(one.boxes.length, 1)
  assert.equal(one.columns, 1)
  assert.equal(one.edges.length, 0)
})

test('columns follow the longest path over needs', () => {
  const layout = layoutChain([todo('T01'), todo('T02', ['T01']), todo('T03', ['T01']), todo('T04', ['T02', 'T03']), todo('T05', ['T01', 'T04'])], measure)
  assert.deepEqual(['T01', 'T02', 'T03', 'T04', 'T05'].map(id => col(layout, id)), [0, 1, 1, 2, 3])
  assert.equal(layout.columns, 4)
  assert.equal(layout.edges.length, 6)
})

test('a needsAll todo lands in the last column and takes edges from the todos nothing needs', () => {
  const layout = layoutChain([todo('T01'), todo('T02', ['T01']), todo('T03'), todo('TZZ', ['T01', 'T02', 'T03'], { needsAll: true })], measure)
  assert.equal(col(layout, 'TZZ'), 2)
  assert.deepEqual(layout.edges.filter(e => e.to === 'TZZ').map(e => e.from).sort(), ['T02', 'T03'])
})

test('a cycle does not hang and the closing edge is flagged', () => {
  const layout = layoutChain([todo('A', ['C']), todo('B', ['A']), todo('C', ['B'])], measure)
  assert.equal(layout.boxes.length, 3)
  assert.equal(layout.edges.filter(e => e.back === true).length, 1)
  const self = layoutChain([todo('A', ['A'])], measure)
  assert.equal(self.edges.length, 0)
})

test('unknown needs are ignored', () => {
  const layout = layoutChain([todo('T01', ['T99']), todo('T02', ['T01', 'NOPE'])], measure)
  assert.equal(layout.edges.length, 1)
  assert.equal(col(layout, 'T02'), 1)
})

test('long titles wrap to at most two lines and boxes in a column do not overlap', () => {
  const long = 'word '.repeat(60)
  const layout = layoutChain([todo('T01', [], { title: long }), todo('T02', [], { title: long })], measure)
  assert.ok(layout.boxes.every(b => b.lines.length <= 2))
  const [a, b] = layout.boxes
  assert.ok(b.y >= a.y + a.h)
  assert.ok(layout.boxes.every(b => b.x + b.w <= layout.width && b.y + b.h <= layout.height))
})

test('150 todos lay out quickly', () => {
  const todos = Array.from({ length: 150 }, (_, i) => todo(`T${i}`, i === 0 ? [] : [`T${i - 1}`, `T${Math.floor(i / 2)}`]))
  const start = performance.now()
  const layout = layoutChain(todos, measure)
  assert.ok(performance.now() - start < 100)
  assert.equal(layout.boxes.length, 150)
  assert.equal(layout.columns, 150)
})
