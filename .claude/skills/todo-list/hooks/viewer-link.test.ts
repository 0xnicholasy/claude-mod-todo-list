import { expect, test } from 'claude-code/testing'
import { FOOTER_ROWS, footerModel, footerRowsFor, portOf } from './viewer-link'

const CODE = 'abcdefghij0123456789_-ABCDEF'
const ON = { webViewer: true, agentView: false, port: 47390, width: 80, bodyRows: 20, focused: true }
// The drawn row at full width, written out by hand so the test does not share the model's arithmetic.
const FULL_ROW = 'Web 127.0.0.1:47390  w: Open  c: Copy link'
const FULL_ROW_UNFOCUSED = 'Web 127.0.0.1:47390  [ Open ]  [ Copy link ]'

test('portOf reads the port of a valid login URL and rejects the rest', () => {
  expect(portOf(`http://127.0.0.1:47390/?c=${CODE}`)).toBe(47390)
  expect(portOf(`http://localhost:47390/?c=${CODE}`)).toBeUndefined()
  expect(portOf('http://127.0.0.1:47390/')).toBeUndefined()
  expect(portOf(`http://127.0.0.1:70000/?c=${CODE}`)).toBeUndefined()
  expect(portOf(`http://127.0.0.1:0/?c=${CODE}`)).toBeUndefined()
})

test('footerModel is absent with the option off, in a subagent view, or in a body under 3 rows', () => {
  expect(footerModel({ ...ON, webViewer: false })).toBeNull()
  expect(footerModel({ ...ON, agentView: true })).toBeNull()
  expect(footerModel({ ...ON, bodyRows: 2 })).toBeNull()
  expect(footerModel({ ...ON, bodyRows: 3 })).not.toBeNull()
  // 0 means the host gave no body height; the footer still draws.
  expect(footerModel({ ...ON, bodyRows: 0 })).not.toBeNull()
})

test('footerModel hides the address and Copy until a launch is known', () => {
  expect(footerModel({ ...ON, port: null })).toEqual({ address: undefined, showCopy: false })
  expect(footerModel(ON)).toEqual({ address: '127.0.0.1:47390', showCopy: true })
})

test('footerModel fits the drawn row to the width: the address shortens, then Copy goes, then the footer', () => {
  expect(footerModel({ ...ON, width: FULL_ROW.length })).toEqual({ address: '127.0.0.1:47390', showCopy: true })
  // One column short: the 15-column address becomes 13 characters and an ellipsis.
  expect(footerModel({ ...ON, width: FULL_ROW.length - 1 })).toEqual({ address: '127.0.0.1:473…', showCopy: true })
  // 'Web w: Open  c: Copy link' is 25 columns: Copy fits, the address does not.
  expect(footerModel({ ...ON, width: 25 })).toEqual({ address: undefined, showCopy: true })
  // At 24 Copy no longer fits; 'Web ' + 11 columns of address + '  w: Open' does.
  expect(footerModel({ ...ON, width: 24 })).toEqual({ address: '127.0.0.1:…', showCopy: false })
  // 'Web w: Open' is 11 columns, the narrowest footer.
  expect(footerModel({ ...ON, width: 11 })).toEqual({ address: undefined, showCopy: false })
  expect(footerModel({ ...ON, width: 10 })).toBeNull()
})

test('footerModel sizes the unfocused row for bordered buttons, which draw 4 wider than their label', () => {
  const off = { ...ON, focused: false }
  expect(footerModel({ ...off, width: FULL_ROW_UNFOCUSED.length })).toEqual({ address: '127.0.0.1:47390', showCopy: true })
  expect(footerModel({ ...off, width: FULL_ROW_UNFOCUSED.length - 1 })).toEqual({ address: '127.0.0.1:473…', showCopy: true })
  // `Web [ Open ]` is 12 wide; Copy needs 2 + 9 + 4 = 15 more.
  expect(footerModel({ ...off, port: null, width: 12 })).toEqual({ address: undefined, showCopy: false })
  expect(footerModel({ ...off, port: null, width: 11 })).toBeNull()
  expect(footerModel({ ...off, width: 26 })?.showCopy).toBe(false)
  expect(footerModel({ ...off, width: 27 })?.showCopy).toBe(true)
})

test('footerModel parts always fit the width in both modes', () => {
  const drawn = (m: { address: string | undefined; showCopy: boolean }, focused: boolean): number =>
    'Web '.length +
    (m.address === undefined ? 0 : m.address.length + 2) +
    (focused ? 'w: Open'.length : '[ Open ]'.length) +
    (m.showCopy ? 2 + (focused ? 'c: Copy link'.length : '[ Copy link ]'.length) : 0)
  for (const focused of [true, false]) {
    for (let width = 1; width <= 80; width++) {
      const m = footerModel({ ...ON, width, focused })
      if (m !== null) expect(drawn(m, focused)).toBeLessThanOrEqual(width)
    }
  }
})

test('footerRowsFor asks for the footer row only when the footer will be drawn', () => {
  expect(footerRowsFor(ON)).toBe(FOOTER_ROWS)
  expect(footerRowsFor({ ...ON, port: null, bodyRows: 0 })).toBe(FOOTER_ROWS)
  expect(footerRowsFor({ ...ON, webViewer: false })).toBe(0)
  expect(footerRowsFor({ ...ON, agentView: true })).toBe(0)
  expect(footerRowsFor({ ...ON, width: 10 })).toBe(0)
  expect(footerRowsFor({ ...ON, bodyRows: 2 })).toBe(0)
})
