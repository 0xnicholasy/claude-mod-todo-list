import { expect, test } from 'claude-code/testing'
import { FOOTER_ROWS, footerModel, footerRowsFor, portOf } from './viewer-link'

const CODE = 'abcdefghij0123456789_-ABCDEF'
const ON = { webViewer: true, agentView: false, port: 47390, width: 80, bodyRows: 20 }
// The drawn row at full width, written out by hand so the test does not share the model's arithmetic.
const FULL_ROW = 'Web 127.0.0.1:47390  w: Open  c: Copy link'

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

test('footerRowsFor asks for the footer row only when the footer will be drawn', () => {
  expect(footerRowsFor(ON)).toBe(FOOTER_ROWS)
  expect(footerRowsFor({ ...ON, port: null, bodyRows: 0 })).toBe(FOOTER_ROWS)
  expect(footerRowsFor({ ...ON, webViewer: false })).toBe(0)
  expect(footerRowsFor({ ...ON, agentView: true })).toBe(0)
  expect(footerRowsFor({ ...ON, width: 10 })).toBe(0)
  expect(footerRowsFor({ ...ON, bodyRows: 2 })).toBe(0)
})
