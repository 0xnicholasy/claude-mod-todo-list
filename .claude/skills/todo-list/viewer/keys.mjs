// Keyboard shortcuts of the viewer, with no DOM: the one list the help panel reads and the matcher the
// page dispatches from. Only the shortcuts marked `new` are matched here; the older bindings (undo, redo,
// copy, paste, arrows, F2, Enter, Tab, Delete, Escape) stay in app.js and are listed for display only.
//
// Display strings. Mac: modifier symbols written together with the key ("⌘⇧Z"), so a string splits into
// keys by its leading symbols. Other platforms: parts joined with " + " ("Ctrl + Shift + Z").
// " / " in either separates alternatives.

export const isMacPlatform = platform => typeof platform === 'string' && /mac|iphone|ipad/i.test(platform)

export const GROUPS = ['General', 'Canvas', 'Plan editing', 'Sessions']

const entry = (id, group, label, mac, other, isNew = false) => ({ id, group, label, mac, other, new: isNew })

export const SHORTCUTS = [
  entry('help', 'General', 'Help', '?', '?', true),
  entry('escape', 'General', 'Close / clear', '⎋', 'Esc'),
  entry('composer', 'General', 'Message Claude', '⌘K', 'Ctrl + K', true),
  entry('view-plan', 'General', 'Show plan', '⌥1', 'Alt + 1', true),
  entry('view-chain', 'General', 'Show chain', '⌥2', 'Alt + 2', true),
  entry('zoom-in', 'Canvas', 'Zoom in', '⌘=', 'Ctrl + =', true),
  entry('zoom-out', 'Canvas', 'Zoom out', '⌘-', 'Ctrl + -', true),
  entry('fit', 'Canvas', 'Fit to view', '⌘0', 'Ctrl + 0', true),
  entry('select-step', 'Canvas', 'Previous / next step', '↑ / ↓', 'Up / Down'),
  entry('select-all', 'Canvas', 'Select all', '⌘A', 'Ctrl + A', true),
  entry('edit-title', 'Plan editing', 'Edit step', '⌘E / F2', 'Ctrl + E / F2', true),
  entry('type-to-edit', 'Plan editing', 'Type to rename', 'Any character', 'Any character'),
  entry('add-after', 'Plan editing', 'Add step after', '↵', 'Enter'),
  entry('indent', 'Plan editing', 'Make sub-step', '⇥', 'Tab'),
  entry('outdent', 'Plan editing', 'Move out of parent', '⇧⇥', 'Shift + Tab'),
  entry('remove', 'Plan editing', 'Delete', '⌘⌫ / ⌫ / ⌦', 'Ctrl + Backspace / Backspace / Delete', true),
  entry('undo', 'Plan editing', 'Undo', '⌘Z', 'Ctrl + Z'),
  entry('redo', 'Plan editing', 'Redo', '⌘⇧Z / ⌘Y', 'Ctrl + Shift + Z / Ctrl + Y'),
  entry('duplicate', 'Plan editing', 'Duplicate', '⌘D', 'Ctrl + D'),
  entry('copy', 'Plan editing', 'Copy', '⌘C', 'Ctrl + C'),
  entry('paste', 'Plan editing', 'Paste', '⌘V', 'Ctrl + V'),
  entry('session-prev', 'Sessions', 'Previous session', '⌥↑', 'Alt + Up', true),
  entry('session-next', 'Sessions', 'Next session', '⌥↓', 'Alt + Down', true),
]

const MAC_MODIFIERS = '⌘⌥⇧⌃'

// A display string as alternatives, each a list of keys: "⌘⇧Z / ⌘Y" -> [['⌘', '⇧', 'Z'], ['⌘', 'Y']].
export const keyParts = (text, mac) =>
  text.split(' / ').map(alternative => {
    if (!mac) return alternative.split(' + ')
    const symbols = []
    let rest = alternative
    while (rest.length > 1 && MAC_MODIFIERS.includes(rest[0])) {
      symbols.push(rest[0])
      rest = rest.slice(1)
    }

    return [...symbols, rest]
  })

// The first alternative of a shortcut, joined for a tooltip: "⌘=" on a Mac, "Ctrl+=" elsewhere.
export const shortcutText = (id, mac) => {
  const found = SHORTCUTS.find(item => item.id === id)
  if (found === undefined) return ''
  const [first] = keyParts(mac ? found.mac : found.other, mac)

  return first.join(mac ? '' : '+')
}

// Which new shortcut a keydown is, or null. `mac` says Command (not Control) is the main modifier.
// Alt combinations match on event.code: Option+1 types a different character on a Mac.
export const matchShortcut = (event, mac) => {
  const { key, code, altKey, shiftKey } = event
  const meta = event.metaKey === true
  const ctrl = event.ctrlKey === true
  const mod = mac ? meta && !ctrl : ctrl && !meta
  const stray = mac ? ctrl : meta
  if (stray) return null
  if (!mod && !meta && !ctrl) {
    if (altKey) {
      if (shiftKey) return null
      if (code === 'Digit1') return 'view-plan'
      if (code === 'Digit2') return 'view-chain'
      if (key === 'ArrowUp') return 'session-prev'
      if (key === 'ArrowDown') return 'session-next'

      return null
    }

    return key === '?' ? 'help' : null
  }
  if (!mod || altKey) return null
  if (code === 'Equal' || code === 'NumpadAdd') return 'zoom-in'
  if (shiftKey) return null
  if (code === 'Minus' || code === 'NumpadSubtract') return 'zoom-out'
  if (code === 'Digit0' || code === 'Numpad0') return 'fit'
  if (code === 'KeyK') return 'composer'
  if (code === 'KeyA') return 'select-all'
  if (code === 'KeyE') return 'edit-title'
  if (key === 'Backspace' || key === 'Delete') return 'remove'

  return null
}

// Whether a matched shortcut may act. Nothing runs during IME composition; with the help dialog open only
// `?` does (it closes the dialog); in a text field only Mod+K does, which leaves it for the message field.
export const shouldRun = (id, { inField, composing, helpOpen }) => {
  if (id === null || composing) return false
  if (helpOpen) return id === 'help'

  return !inField || id === 'composer'
}
