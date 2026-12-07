import { expect, test } from 'claude-code/testing'
import { DEFAULT_APPROVAL_RULE } from './approval'
import { effectiveSettings, guardsTurnedOff, parseSettingsFile, settingsFilePath, settingsOffText } from './settings-file'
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
  expect(guardsTurnedOff({}, { approval: false })).toEqual(['approval'])
  expect(guardsTurnedOff({ approval: true }, { approval: false, enforce: false })).toEqual(['approval', 'plan enforcement'])
  expect(guardsTurnedOff({ approval: false }, { approval: false })).toEqual([])
  expect(guardsTurnedOff({ enforce: false }, {})).toEqual([])
  expect(settingsOffText(['approval', 'plan enforcement'])).toBe('todo-list: the viewer settings turned approval and plan enforcement off.')
})
