import { expect, test } from 'claude-code/testing'
import { bandLineBudget, bandVisible, isPosition, parsePosition, switchActions } from './position'

test('parsePosition accepts bottom and counts anything else as auto', () => {
  expect(parsePosition('bottom')).toBe('bottom')
  expect(parsePosition('auto')).toBe('auto')
  expect(parsePosition('right')).toBe('auto')
  expect(parsePosition(undefined)).toBe('auto')
  expect(parsePosition(1)).toBe('auto')
})

test('isPosition accepts only the two strings', () => {
  expect(isPosition('auto')).toBe(true)
  expect(isPosition('bottom')).toBe(true)
  expect(isPosition('right')).toBe(false)
  expect(isPosition(null)).toBe(false)
})

test('the band shows only in bottom mode, once shown, with no survey', () => {
  expect(bandVisible({ mode: 'bottom', shown: true, hasSurvey: false })).toBe(true)
  expect(bandVisible({ mode: 'bottom', shown: false, hasSurvey: false })).toBe(false)
  expect(bandVisible({ mode: 'bottom', shown: true, hasSurvey: true })).toBe(false)
  expect(bandVisible({ mode: 'auto', shown: true, hasSurvey: false })).toBe(false)
})

test('the line budget takes the footer and the two frame rows from the scroll rows, else maxRows, never under 1', () => {
  expect(bandLineBudget({ bodyRows: 10, maxRows: 30, footerRows: 1, frameRows: 2 })).toBe(7)
  expect(bandLineBudget({ bodyRows: undefined, maxRows: 12, footerRows: 0, frameRows: 2 })).toBe(10)
  expect(bandLineBudget({ bodyRows: 2, maxRows: 12, footerRows: 1, frameRows: 2 })).toBe(1)
})

test('switching to bottom closes an open pane and shows the band; with no pane it changes nothing', () => {
  expect(switchActions({ mode: 'bottom', bandShown: false, paneOpen: true })).toEqual({ closePane: true, openPane: false, bandShown: true })
  expect(switchActions({ mode: 'bottom', bandShown: false, paneOpen: false })).toEqual({ closePane: false, openPane: false, bandShown: undefined })
})

test('switching to auto hides a shown band and opens the pane', () => {
  expect(switchActions({ mode: 'auto', bandShown: true, paneOpen: false })).toEqual({ closePane: false, openPane: true, bandShown: false })
  expect(switchActions({ mode: 'auto', bandShown: false, paneOpen: true })).toEqual({ closePane: false, openPane: false, bandShown: undefined })
})
