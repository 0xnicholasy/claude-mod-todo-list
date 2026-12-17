import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { DEFAULT_SETTINGS, parseSettings, readSettings, sanitizeSettings, settingsFile, writeSettings } from './settings.mjs'

test('known keys with the right types are kept, the rest is dropped', () => {
  const raw = { v: 1, approval: false, enforce: 'no', openBuilder: false, autoOpenPane: true, panelPosition: 'bottom', webViewer: false, extra: 1, approvalRule: { minSteps: 3, nested: false, parallel: true, userSteps: false } }
  assert.deepEqual(sanitizeSettings(raw), { approval: false, openBuilder: false, autoOpenPane: true, panelPosition: 'bottom', approvalRule: { minSteps: 3, nested: false, parallel: true, userSteps: false } })
})

test('minSteps is clamped to an integer 0..50 and invalid rule keys take their defaults', () => {
  assert.equal(sanitizeSettings({ approvalRule: { minSteps: 99.7 } }).approvalRule.minSteps, 50)
  assert.equal(sanitizeSettings({ approvalRule: { minSteps: -4 } }).approvalRule.minSteps, 0)
  assert.equal(sanitizeSettings({ approvalRule: { minSteps: 2.9 } }).approvalRule.minSteps, 2)
  assert.deepEqual(sanitizeSettings({ approvalRule: { minSteps: 'x', nested: 1 } }).approvalRule, DEFAULT_SETTINGS.approvalRule)
  assert.deepEqual(sanitizeSettings({ approvalRule: 'x' }), {})
  assert.deepEqual(sanitizeSettings([1]), {})
  assert.deepEqual(parseSettings('{broken'), {})
})

test('writeSettings stores validated values atomically with mode 0600 and readSettings reads them back', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-settings-'))
  const dir = path.join(folder, 'sessions')
  const stored = writeSettings(dir, { approval: false, approvalRule: { minSteps: 400 }, bogus: true })
  assert.deepEqual(stored, { approval: false, approvalRule: { ...DEFAULT_SETTINGS.approvalRule, minSteps: 50 } })
  assert.deepEqual(readSettings(dir), stored)
  assert.equal(fs.statSync(settingsFile(dir)).mode & 0o777, 0o600)
  assert.deepEqual(fs.readdirSync(folder), ['settings.json'])
  assert.equal(JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8')).v, 2)
  fs.rmSync(folder, { recursive: true, force: true })
})

const NEW_RULE = { minSteps: 10, nested: false, parallel: false, userSteps: false }

test('a version 1 file is migrated on read: the old default triggers turn off and the step count rises to at least 10', () => {
  const file = '{"v":1,"autoOpenPane":false,"approvalRule":{"minSteps":8,"nested":true,"parallel":true,"userSteps":true}}'
  assert.deepEqual(parseSettings(file), { autoOpenPane: false, approvalRule: NEW_RULE })
  assert.deepEqual(DEFAULT_SETTINGS.approvalRule, NEW_RULE)
  const steps = n => parseSettings(`{"v":1,"approvalRule":{"minSteps":${n},"nested":true}}`).approvalRule.minSteps
  assert.deepEqual([0, 1, 3, 4, 5, 20].map(steps), [0, 1, 3, 4, 10, 20])
  assert.deepEqual(parseSettings('{"approvalRule":{"minSteps":6,"nested":true}}').approvalRule, NEW_RULE)
})

test('a version 2 file is read as it is, and the page body is not migrated', () => {
  const rule = { minSteps: 7, nested: true, parallel: true, userSteps: true }
  assert.deepEqual(parseSettings(JSON.stringify({ v: 2, approvalRule: rule })), { approvalRule: rule })
  assert.deepEqual(sanitizeSettings({ approvalRule: rule }), { approvalRule: rule })
})
