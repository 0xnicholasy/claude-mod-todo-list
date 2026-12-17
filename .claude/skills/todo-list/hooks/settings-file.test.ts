import { expect, test } from 'claude-code/testing'
import { DEFAULT_APPROVAL_RULE } from './approval'
import { effectiveSettings, guardsWeakened, migrateV1Rule, parseSettingsFile, settingsFilePath, weakenedText } from './settings-file'
import type { EffectiveSettings } from './settings-file'

const OPTIONS: EffectiveSettings = { approval: true, openBuilder: true, webViewer: true, enforce: true, approvalRule: DEFAULT_APPROVAL_RULE, autoOpenPane: false, panelPosition: 'auto' }

test('a valid file parses to its values and unknown keys are ignored', () => {
  const text = JSON.stringify({ v: 2, approval: false, enforce: false, openBuilder: false, autoOpenPane: true, webViewer: false, extra: 1, approvalRule: { minSteps: 3, nested: false, parallel: true, userSteps: false } })
  expect(parseSettingsFile(text)).toEqual({ approval: false, enforce: false, openBuilder: false, autoOpenPane: true, approvalRule: { minSteps: 3, nested: false, parallel: true, userSteps: false } })
})

test('panelPosition is read only as auto or bottom, and overlays the option', () => {
  expect(parseSettingsFile('{"v":2,"panelPosition":"bottom"}')).toEqual({ panelPosition: 'bottom' })
  expect(parseSettingsFile('{"v":2,"panelPosition":"auto"}')).toEqual({ panelPosition: 'auto' })
  expect(parseSettingsFile('{"v":2,"panelPosition":"right"}')).toEqual({})
  expect(parseSettingsFile('{"v":2,"panelPosition":true}')).toEqual({})
  expect(effectiveSettings(OPTIONS, { panelPosition: 'bottom' }).panelPosition).toBe('bottom')
  expect(effectiveSettings({ ...OPTIONS, panelPosition: 'bottom' }, {}).panelPosition).toBe('bottom')
})

test('wrong types are dropped, minSteps is clamped to an integer 0..50 and a broken file gives no overrides', () => {
  expect(parseSettingsFile('{"v":2,"approval":"yes","enforce":1,"approvalRule":{"minSteps":99.7}}')).toEqual({ approvalRule: { ...DEFAULT_APPROVAL_RULE, minSteps: 50 } })
  expect(parseSettingsFile('{"v":2,"approvalRule":{"minSteps":-4,"nested":"no"}}')).toEqual({ approvalRule: { ...DEFAULT_APPROVAL_RULE, minSteps: 0 } })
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
  const rule = { ...DEFAULT_APPROVAL_RULE, nested: true, parallel: true, userSteps: true }
  const loosened = ['loosened the approval rule']
  expect(guardsWeakened({}, { approvalRule: { ...rule, minSteps: 50 } })).toEqual(loosened)
  expect(guardsWeakened({ approvalRule: rule }, { approvalRule: { ...rule, nested: false } })).toEqual(loosened)
  expect(guardsWeakened({ approvalRule: { ...rule, minSteps: 3 } }, { approvalRule: { ...rule, minSteps: 4, userSteps: false } })).toEqual(loosened)
  expect(guardsWeakened({}, { approvalRule: { ...rule, minSteps: 2 } })).toEqual([])
  expect(guardsWeakened({}, { approvalRule: rule })).toEqual([])
  expect(guardsWeakened({ approvalRule: { ...rule, minSteps: 0 } }, { approvalRule: { ...rule, minSteps: 1 } })).toEqual([])
  expect(guardsWeakened({ approvalRule: { ...rule, parallel: false } }, { approvalRule: { ...rule, parallel: false } })).toEqual([])
  expect(guardsWeakened({ approvalRule: { ...DEFAULT_APPROVAL_RULE, minSteps: 20 } }, {})).toEqual([])
  expect(guardsWeakened({ approvalRule: { ...rule, minSteps: 2 } }, {})).toEqual(loosened)
})

const USER_FILE = '{"v":1,"autoOpenPane":false,"approvalRule":{"minSteps":8,"nested":true,"parallel":true,"userSteps":true}}'
const NEW_DEFAULTS = { minSteps: 10, nested: false, parallel: false, userSteps: false }

test('a version 1 file is migrated on read: the old default triggers turn off and the step count rises to at least 10', () => {
  expect(parseSettingsFile(USER_FILE)).toEqual({ autoOpenPane: false, approvalRule: NEW_DEFAULTS })
  expect(guardsWeakened({}, parseSettingsFile(USER_FILE))).toEqual([])
  expect(migrateV1Rule({ minSteps: 5, nested: true, parallel: false, userSteps: true })).toEqual(NEW_DEFAULTS)
  const steps = (n: number): number | undefined => parseSettingsFile(`{"v":1,"approvalRule":{"minSteps":${n},"nested":true}}`).approvalRule?.minSteps
  expect([steps(0), steps(1), steps(3), steps(4), steps(5), steps(20)]).toEqual([0, 1, 3, 4, 10, 20])
  // A file with no version is a version 1 file.
  expect(parseSettingsFile('{"approvalRule":{"minSteps":6,"nested":true}}').approvalRule).toEqual(NEW_DEFAULTS)
})

test('a version 2 file is read as it is, so nested true stays true', () => {
  const rule = { minSteps: 7, nested: true, parallel: true, userSteps: true }
  expect(parseSettingsFile(JSON.stringify({ v: 2, approvalRule: rule }))).toEqual({ approvalRule: rule })
})
