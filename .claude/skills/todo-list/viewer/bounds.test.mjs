import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clampView } from './bounds.mjs'

const area = { width: 1000, height: 800, top: 32, bottom: 700 }
const content = { width: 400, height: 300 }

test('content that fits is centred on both axes whatever the view says', () => {
  const next = clampView({ x: -500, y: 900, k: 1 }, content, area)
  assert.equal(next.x, 300)
  assert.equal(next.y, 32 + (668 - 300) / 2)
  assert.equal(next.k, 1)
})

test('content larger than the area is clamped in both directions', () => {
  const big = { width: 2000, height: 1500 }
  const far = clampView({ x: 400, y: 400, k: 1 }, big, area)
  assert.equal(far.x, 0)
  assert.equal(far.y, 32)
  const near = clampView({ x: -5000, y: -5000, k: 1 }, big, area)
  assert.equal(near.x, 1000 - 2000)
  assert.equal(near.y, 700 - 1500)
  const inside = clampView({ x: -300, y: -200, k: 1 }, big, area)
  assert.equal(inside.x, -300)
  assert.equal(inside.y, -200)
})

test('zoomed in, every edge of the content can reach its area edge', () => {
  const k = 3
  const left = clampView({ x: 9999, y: 9999, k }, content, area)
  const right = clampView({ x: -9999, y: -9999, k }, content, area)
  assert.equal(left.x, 0)
  assert.equal(left.y, 32)
  assert.equal(right.x + content.width * k, 1000)
  assert.equal(right.y + content.height * k, 700)
})

test('the bottom edge stops at the composer reserve, not the canvas bottom', () => {
  const tall = { width: 400, height: 2000 }
  const noComposer = clampView({ x: 0, y: -9999, k: 1 }, tall, { ...area, bottom: 768 })
  const withComposer = clampView({ x: 0, y: -9999, k: 1 }, tall, { ...area, bottom: 768 - 72 })
  assert.equal(noComposer.y + tall.height, 768)
  assert.equal(withComposer.y + tall.height, 696)
})

test('a left offset shifts the horizontal range', () => {
  const next = clampView({ x: 0, y: 0, k: 1 }, content, { ...area, left: 32, width: 936 })
  assert.equal(next.x, 32 + (936 - 400) / 2)
})
