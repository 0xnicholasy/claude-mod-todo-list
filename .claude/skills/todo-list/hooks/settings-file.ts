import { DEFAULT_APPROVAL_RULE } from './approval'
import type { ApprovalRule } from './approval'

// The settings the person changes in the web viewer, kept in `<config>/todo-list/settings.json`
// beside viewer.json. Every key is optional; a key that is missing or invalid means "use the
// plugin option". `webViewer` is an option only and never lives in the file.
export type SettingsOverlay = {
  approval?: boolean
  approvalRule?: ApprovalRule
  enforce?: boolean
  openBuilder?: boolean
  autoOpenPane?: boolean
}

export type EffectiveSettings = {
  approval: boolean
  openBuilder: boolean
  webViewer: boolean
  enforce: boolean
  approvalRule: ApprovalRule
  autoOpenPane: boolean
}

export const SETTINGS_FILE_VERSION = 1
export const MAX_MIN_STEPS = 50

// The file sits in the parent folder of the sessions snapshot dir.
export const settingsFilePath = (sessionsDir: string): string => `${sessionsDir.replace(/\/+$/, '').replace(/\/[^/]*$/, '')}/settings.json`

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'

// minSteps is clamped to an integer 0..50; a non-number is dropped.
export const clampMinSteps = (v: unknown): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined

  return Math.min(MAX_MIN_STEPS, Math.max(0, Math.trunc(v)))
}

// Parses the file text. A broken file, a non-object or unknown keys give no overrides for them.
export const parseSettingsFile = (text: string): SettingsOverlay => {
  let raw: unknown // JSON.parse output; every field is type-checked below.
  try {
    raw = JSON.parse(text)
  } catch {
    return {}
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const obj = raw as Record<string, unknown> // narrowed to a plain object above; values checked per key.
  const out: SettingsOverlay = {}
  if (isBool(obj.approval)) out.approval = obj.approval
  if (isBool(obj.enforce)) out.enforce = obj.enforce
  if (isBool(obj.openBuilder)) out.openBuilder = obj.openBuilder
  if (isBool(obj.autoOpenPane)) out.autoOpenPane = obj.autoOpenPane
  const rule = obj.approvalRule
  if (typeof rule === 'object' && rule !== null && !Array.isArray(rule)) {
    const r = rule as Record<string, unknown> // plain object checked above; keys checked below.
    out.approvalRule = {
      minSteps: clampMinSteps(r.minSteps) ?? DEFAULT_APPROVAL_RULE.minSteps,
      nested: isBool(r.nested) ? r.nested : DEFAULT_APPROVAL_RULE.nested,
      parallel: isBool(r.parallel) ? r.parallel : DEFAULT_APPROVAL_RULE.parallel,
      userSteps: isBool(r.userSteps) ? r.userSteps : DEFAULT_APPROVAL_RULE.userSteps,
    }
  }

  return out
}

// Plugin options overlaid by the file.
export const effectiveSettings = (options: EffectiveSettings, overlay: SettingsOverlay): EffectiveSettings => ({
  approval: overlay.approval ?? options.approval,
  openBuilder: overlay.openBuilder ?? options.openBuilder,
  webViewer: options.webViewer,
  enforce: overlay.enforce ?? options.enforce,
  approvalRule: overlay.approvalRule ?? options.approvalRule,
  autoOpenPane: overlay.autoOpenPane ?? options.autoOpenPane,
})

// The guards a newly read file turns off that the last read left on (or did not set). Shown as a toast,
// so a file changed outside the page, for example by Claude's own tools, never weakens a guard silently.
export const guardsTurnedOff = (before: SettingsOverlay, after: SettingsOverlay): string[] => {
  const off: string[] = []
  if (after.approval === false && before.approval !== false) off.push('approval')
  if (after.enforce === false && before.enforce !== false) off.push('plan enforcement')

  return off
}

export const settingsOffText = (off: string[]): string => `todo-list: the viewer settings turned ${off.join(' and ')} off.`
