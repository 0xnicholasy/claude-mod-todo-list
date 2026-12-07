import { expect, test } from 'claude-code/testing'
import { DEFAULT_APPROVAL_RULE } from './approval'
import { effectiveSettings, guardsWeakened, parseSettingsFile, settingsFilePath, weakenedText } from './settings-file'
import type { EffectiveSettings } from './settings-file'

const OPTIONS: EffectiveSettings = { approval: true, openBuilder: true, webViewer: true, enforce: true, approvalRule: DEFAULT_APPROVAL_RULE, autoOpenPane: false }

test('a valid file parses to its values and unknown keys are ignored', () => {
  const text = JSON.stringify({ v: 1, approval: false, enforce: false, openBuilder: false, autoOpenPane: true, webViewer: false, extra: 1, approvalRule: { minSteps: 3, nested: false, parallel: true, userSteps: false } })
  expect(parseSettingsFile(text)).toEqual({ approval: false, enforce: false, openBuilder: false, autoOpenPane: true, approvalRule: { minSteps: 3, nested: false, parallel: true, userSteps: false } })
})

test('wrong types are dropped, minSteps is clamped to an integer 0..50 and a broken file gives no overrides', () => {
  expect(parseSettingsFile('{"approval":"yes","enforce":1,"approvalRule":{"minSteps":99.7}}')).toEqual({ approvalRule: { ...DEFAULT_APPROVAL_RULE, minSteps: 50 } })
  expect(parseSettingsFile('{"approvalRule":{"minSteps":-4,"nested":"no"}}')).toEqual({ approvalRule: { ...DEFAULT_APPROVAL_RULE, minSteps: 0 } })
  expect(parseSettingsFile('{"approvalRule":"x"}')).toEqual({})
  expect(parseSettingsFile('{not json')).toEqual({})
  expect(parseSettingsFile('[1,2]')).toEqual({})
  expect(parseSettingsFile('')).toEqual({})
})

test('the file overlays the options and the file path sits beside the sessions folder', () => {
  expect(effectiveSettings(OPTIONS, {})).toEqual(OPTIONS)
  expect(effectiveSettings(OPTIONS, { approval: false, autoOpenPane: true })).toEqual({ ...OPTIONS, approval: false, autoOpenPane: true })
  expect(settingsFilePath('/cfg/todo-list/sessions')).toBe('/cfg/todo-list/settings.json')
})

test('a read that newly turns approval or enforcement off is named once, and an unchanged off is not', () => {
  expect(guardsWeakened({}, { approval: false })).toEqual(['turned approval off'])
  expect(guardsWeakened({ approval: true }, { approval: false, enforce: false })).toEqual(['turned approval off', 'turned plan enforcement off'])
  expect(guardsWeakened({ approval: false }, { approval: false })).toEqual([])
  expect(guardsWeakened({ enforce: false }, {})).toEqual([])
  expect(weakenedText(['turned approval off', 'loosened the approval rule'])).toBe('todo-list: the viewer settings turned approval off and loosened the approval rule.')
})

test('a rule that lets more plans start without approval is named, a stricter or equal one is not', () => {
  const rule = DEFAULT_APPROVAL_RULE
  const loosened = ['loosened the approval rule']
  expect(guardsWeakened({}, { approvalRule: { ...rule, minSteps: 50 } })).toEqual(loosened)
  expect(guardsWeakened({}, { approvalRule: { ...rule, nested: false } })).toEqual(loosened)
  expect(guardsWeakened({ approvalRule: { ...rule, minSteps: 3 } }, { approvalRule: { ...rule, minSteps: 4, userSteps: false } })).toEqual(loosened)
  expect(guardsWeakened({}, { approvalRule: { ...rule, minSteps: 2 } })).toEqual([])
  expect(guardsWeakened({ approvalRule: { ...rule, minSteps: 0 } }, { approvalRule: { ...rule, minSteps: 1 } })).toEqual([])
  expect(guardsWeakened({ approvalRule: { ...rule, parallel: false } }, { approvalRule: { ...rule, parallel: false } })).toEqual([])
  expect(guardsWeakened({ approvalRule: { ...rule, minSteps: 9 } }, {})).toEqual([])
  expect(guardsWeakened({ approvalRule: { ...rule, minSteps: 2 } }, {})).toEqual(loosened)
})
