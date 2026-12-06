import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GROUPS, isMacPlatform, keyParts, matchShortcut, shortcutText, SHORTCUTS, shouldRun } from './keys.mjs'

const press = (key, code, held = {}) => ({ key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...held })

test('Mac, iPhone and iPad platform strings are Mac; the rest are not', () => {
  assert.equal(isMacPlatform('MacIntel'), true)
  assert.equal(isMacPlatform('macOS'), true)
  assert.equal(isMacPlatform('iPhone'), true)
  assert.equal(isMacPlatform('Win32'), false)
  assert.equal(isMacPlatform('Linux x86_64'), false)
  assert.equal(isMacPlatform(undefined), false)
})

test('Option+1 on a Mac matches on the key code, not the character it types', () => {
  assert.equal(matchShortcut(press('¡', 'Digit1', { altKey: true }), true), 'view-plan')
  assert.equal(matchShortcut(press('™', 'Digit2', { altKey: true }), true), 'view-chain')
  assert.equal(matchShortcut(press('1', 'Digit1', { altKey: true }), false), 'view-plan')
})

test('Alt with the arrows switches sessions, and not with Shift or a modifier', () => {
  assert.equal(matchShortcut(press('ArrowUp', 'ArrowUp', { altKey: true }), true), 'session-prev')
  assert.equal(matchShortcut(press('ArrowDown', 'ArrowDown', { altKey: true }), false), 'session-next')
  assert.equal(matchShortcut(press('ArrowDown', 'ArrowDown', { altKey: true, shiftKey: true }), true), null)
  assert.equal(matchShortcut(press('ArrowDown', 'ArrowDown', { altKey: true, metaKey: true }), true), null)
  assert.equal(matchShortcut(press('ArrowDown', 'ArrowDown'), true), null)
})

test('Command and = zooms in on a Mac, with or without Shift', () => {
  assert.equal(matchShortcut(press('=', 'Equal', { metaKey: true }), true), 'zoom-in')
  assert.equal(matchShortcut(press('+', 'Equal', { metaKey: true, shiftKey: true }), true), 'zoom-in')
  assert.equal(matchShortcut(press('+', 'NumpadAdd', { metaKey: true }), true), 'zoom-in')
})

test('zoom out and fit use the minus and zero keys', () => {
  assert.equal(matchShortcut(press('-', 'Minus', { metaKey: true }), true), 'zoom-out')
  assert.equal(matchShortcut(press('-', 'NumpadSubtract', { ctrlKey: true }), false), 'zoom-out')
  assert.equal(matchShortcut(press('0', 'Digit0', { metaKey: true }), true), 'fit')
  assert.equal(matchShortcut(press('0', 'Numpad0', { ctrlKey: true }), false), 'fit')
})

test('the same shortcuts use Control, not Command, on other platforms', () => {
  assert.equal(matchShortcut(press('=', 'Equal', { ctrlKey: true }), false), 'zoom-in')
  assert.equal(matchShortcut(press('k', 'KeyK', { ctrlKey: true }), false), 'composer')
  assert.equal(matchShortcut(press('=', 'Equal', { metaKey: true }), false), null)
})

test('Control on a Mac does not match a Command shortcut, nor do both held', () => {
  assert.equal(matchShortcut(press('=', 'Equal', { ctrlKey: true }), true), null)
  assert.equal(matchShortcut(press('a', 'KeyA', { ctrlKey: true }), true), null)
  assert.equal(matchShortcut(press('a', 'KeyA', { ctrlKey: true, metaKey: true }), true), null)
  assert.equal(matchShortcut(press('a', 'KeyA', { ctrlKey: true, metaKey: true }), false), null)
})

test('Mod plus K, A and E are the composer, select all and edit title', () => {
  assert.equal(matchShortcut(press('k', 'KeyK', { metaKey: true }), true), 'composer')
  assert.equal(matchShortcut(press('a', 'KeyA', { metaKey: true }), true), 'select-all')
  assert.equal(matchShortcut(press('e', 'KeyE', { metaKey: true }), true), 'edit-title')
  assert.equal(matchShortcut(press('A', 'KeyA', { metaKey: true, shiftKey: true }), true), null)
  assert.equal(matchShortcut(press('a', 'KeyA', { metaKey: true, altKey: true }), true), null)
})

test('Mod plus Backspace or Delete removes; the bare keys are left to the old handler', () => {
  assert.equal(matchShortcut(press('Backspace', 'Backspace', { metaKey: true }), true), 'remove')
  assert.equal(matchShortcut(press('Delete', 'Delete', { ctrlKey: true }), false), 'remove')
  assert.equal(matchShortcut(press('Backspace', 'Backspace'), true), null)
  assert.equal(matchShortcut(press('Delete', 'Delete'), false), null)
})

test('a question mark opens help, typed with Shift, but not with a modifier or Alt', () => {
  assert.equal(matchShortcut(press('?', 'Slash', { shiftKey: true }), true), 'help')
  assert.equal(matchShortcut(press('?', 'Slash', { shiftKey: true }), false), 'help')
  assert.equal(matchShortcut(press('?', 'Slash', { shiftKey: true, metaKey: true }), true), null)
  assert.equal(matchShortcut(press('?', 'Slash', { shiftKey: true, altKey: true }), true), null)
})

test('plain letters, digits and the old bindings are not new shortcuts', () => {
  for (const [key, code] of [['a', 'KeyA'], ['k', 'KeyK'], ['1', 'Digit1'], ['=', 'Equal'], ['Enter', 'Enter'], ['Tab', 'Tab'], ['F2', 'F2'], ['Escape', 'Escape']]) {
    assert.equal(matchShortcut(press(key, code), true), null, key)
  }
  assert.equal(matchShortcut(press('z', 'KeyZ', { metaKey: true }), true), null)
  assert.equal(matchShortcut(press('d', 'KeyD', { metaKey: true }), true), null)
})

test('every shortcut has both labels, and every id the matcher returns is listed as new', () => {
  const ids = new Set(SHORTCUTS.map(item => item.id))
  assert.equal(ids.size, SHORTCUTS.length)
  for (const item of SHORTCUTS) {
    assert.ok(GROUPS.includes(item.group), item.id)
    assert.ok(item.label !== '' && item.mac !== '' && item.other !== '', item.id)
  }
  for (const id of ['help', 'zoom-in', 'zoom-out', 'fit', 'view-plan', 'view-chain', 'session-prev', 'session-next', 'composer', 'select-all', 'edit-title', 'remove']) {
    assert.equal(SHORTCUTS.find(item => item.id === id)?.new, true, id)
  }
})

test('display strings split into keys, alternatives and tooltip text', () => {
  assert.deepEqual(keyParts('⌘⇧Z / ⌘Y', true), [['⌘', '⇧', 'Z'], ['⌘', 'Y']])
  assert.deepEqual(keyParts('⌥↑', true), [['⌥', '↑']])
  assert.deepEqual(keyParts('Any character', true), [['Any character']])
  assert.deepEqual(keyParts('Ctrl + Shift + Z / Ctrl + Y', false), [['Ctrl', 'Shift', 'Z'], ['Ctrl', 'Y']])
  assert.equal(shortcutText('zoom-in', true), '⌘=')
  assert.equal(shortcutText('fit', false), 'Ctrl+0')
  assert.equal(shortcutText('nothing', true), '')
})

test('shouldRun blocks composition, limits a text field to Mod+K and the open help dialog to ?', () => {
  const free = { inField: false, composing: false, helpOpen: false }
  assert.equal(shouldRun(null, free), false)
  assert.equal(shouldRun('zoom-in', free), true)
  assert.equal(shouldRun('composer', { ...free, composing: true }), false)
  assert.equal(shouldRun('zoom-in', { ...free, inField: true }), false)
  assert.equal(shouldRun('help', { ...free, inField: true }), false)
  assert.equal(shouldRun('composer', { ...free, inField: true }), true)
  assert.equal(shouldRun('help', { ...free, helpOpen: true }), true)
  assert.equal(shouldRun('composer', { ...free, helpOpen: true }), false)
  assert.equal(shouldRun('zoom-in', { ...free, helpOpen: true }), false)
})
