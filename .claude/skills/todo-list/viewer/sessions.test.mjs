import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resumeCommand, sessionColor, sessionLabel, sessionLink, shortId } from './sessions.mjs'

test('sessionColor is deterministic and a #rrggbb string', () => {
  assert.equal(sessionColor('abc123'), sessionColor('abc123'))
  assert.match(sessionColor('abc123'), /^#[0-9a-f]{6}$/)
  assert.match(sessionColor(''), /^#[0-9a-f]{6}$/)
})

test('different ids get different colours and spread around the wheel', () => {
  assert.notEqual(sessionColor('session-a'), sessionColor('session-b'))
  const ids = Array.from({ length: 40 }, (_, i) => `id-${i}`)
  const colours = new Set(ids.map(sessionColor))
  assert.ok(colours.size >= 30, `only ${colours.size} distinct colours`)
})

test('shortId is the first 8 characters', () => {
  assert.equal(shortId('0123456789abcdef'), '01234567')
  assert.equal(shortId('abc'), 'abc')
})

test('sessionLabel prefers the name, then the project, then the short id', () => {
  assert.equal(sessionLabel({ sessionId: '0123456789', name: 'Fix login', project: 'app' }), 'Fix login')
  assert.equal(sessionLabel({ sessionId: '0123456789', name: '', project: 'app' }), 'app')
  assert.equal(sessionLabel({ sessionId: '0123456789', name: '  ', project: '' }), '01234567')
  assert.equal(sessionLabel({ sessionId: '0123456789' }), '01234567')
})

test('sessionLink encodes the id and never carries a login code', () => {
  assert.equal(sessionLink('http://127.0.0.1:5000', 'a b/c'), 'http://127.0.0.1:5000/#a%20b%2Fc')
  assert.ok(!sessionLink('http://127.0.0.1:5000', 'abc').includes('?c='))
})

test('resumeCommand names the session id', () => {
  assert.equal(resumeCommand('abc-123'), 'claude --resume abc-123')
})
