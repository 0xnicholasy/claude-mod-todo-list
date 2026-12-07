import { expect, test } from 'claude-code/testing'
import { COPY_COMMAND, FOOTER_ROWS, footerModel, footerRowsFor, keyLabel, OPEN_COMMAND, portOf } from './viewer-link'

const CODE = 'abcdefghij0123456789_-ABCDEF'
const ON = { webViewer: true, agentView: false, port: 47390, width: 80, bodyRows: 20, focused: true }
// The drawn row at full width, written out by hand so the test does not share the model's arithmetic.
const FULL_ROW = 'Web 127.0.0.1:47390  w: Open  c: Copy link'
const FULL_ROW_UNFOCUSED = 'Web 127.0.0.1:47390  /todo w: Open  /todo c: Copy link'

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

test('footerModel sizes the unfocused row for the /todo short forms it names', () => {
  const off = { ...ON, focused: false }
  expect(footerModel({ ...off, width: FULL_ROW_UNFOCUSED.length })).toEqual({ address: '127.0.0.1:47390', showCopy: true })
  expect(footerModel({ ...off, width: FULL_ROW_UNFOCUSED.length - 1 })).toEqual({ address: '127.0.0.1:473…', showCopy: true })
  // `Web /todo w: Open` is 17 wide; Copy needs 2 + `/todo c: Copy link` (18) = 20 more.
  expect(footerModel({ ...off, port: null, width: 17 })).toEqual({ address: undefined, showCopy: false })
  expect(footerModel({ ...off, port: null, width: 16 })).toBeNull()
  expect(footerModel({ ...off, width: 36 })?.showCopy).toBe(false)
  expect(footerModel({ ...off, width: 37 })?.showCopy).toBe(true)
})

test('the footer names the pane hotkey when focused and the /todo short form from the prompt', () => {
  // commands.ts parses these short forms: `/todo w` opens the viewer, `/todo c` copies the link.
  expect(keyLabel('w', true)).toBe('w')
  expect(OPEN_COMMAND).toBe('/todo w')
  expect(COPY_COMMAND).toBe('/todo c')
})

test('footerModel parts always fit the width in both modes', () => {
  const drawn = (m: { address: string | undefined; showCopy: boolean }, focused: boolean): number =>
    'Web '.length +
    (m.address === undefined ? 0 : m.address.length + 2) +
    (focused ? 'w: Open'.length : '/todo w: Open'.length) +
    (m.showCopy ? 2 + (focused ? 'c: Copy link'.length : '/todo c: Copy link'.length) : 0)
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
