import { DEFAULT_APPROVAL_RULE } from './approval'
import type { ApprovalRule } from './approval'
import { isPosition } from './position'
import type { PanelPosition } from './position'

// The settings the person changes in the web viewer, kept in `<config>/todo-list/settings.json`
// beside viewer.json. Every key is optional; a key that is missing or invalid means "use the
// plugin option". `webViewer` is an option only and never lives in the file.
export type SettingsOverlay = {
  approval?: boolean
  approvalRule?: ApprovalRule
  enforce?: boolean
  openBuilder?: boolean
  autoOpenPane?: boolean
  panelPosition?: PanelPosition
}

export type EffectiveSettings = {
  approval: boolean
  openBuilder: boolean
  webViewer: boolean
  enforce: boolean
  approvalRule: ApprovalRule
  autoOpenPane: boolean
  panelPosition: PanelPosition
}

export const SETTINGS_FILE_VERSION = 2
export const MAX_MIN_STEPS = 50

// The file sits in the parent folder of the sessions snapshot dir.
export const settingsFilePath = (sessionsDir: string): string => `${sessionsDir.replace(/\/+$/, '').replace(/\/[^/]*$/, '')}/settings.json`

// Type guard over untyped JSON values, so the input has to be unknown.
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'

// minSteps is clamped to an integer 0..50; a non-number is dropped.
export const clampMinSteps = (v: unknown): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined

  return Math.min(MAX_MIN_STEPS, Math.max(0, Math.trunc(v)))
}

// Parses the file text. A broken file, a non-object or unknown keys give no overrides for them.
// Version 1 files saved the old defaults (nested, parallel and user-step triggers on, 5 steps) along with the rule.
// Turn the triggers off and raise a step count of 5 or more to at least 10; a lower count was a deliberate choice.
export const migrateV1Rule = (rule: ApprovalRule): ApprovalRule => ({
  minSteps: rule.minSteps < 5 ? rule.minSteps : Math.max(rule.minSteps, DEFAULT_APPROVAL_RULE.minSteps),
  nested: false,
  parallel: false,
  userSteps: false,
})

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
  if (isPosition(obj.panelPosition)) out.panelPosition = obj.panelPosition
  const rule = obj.approvalRule
  if (typeof rule === 'object' && rule !== null && !Array.isArray(rule)) {
    const r = rule as Record<string, unknown> // plain object checked above; keys checked below.
    const read: ApprovalRule = {
      minSteps: clampMinSteps(r.minSteps) ?? DEFAULT_APPROVAL_RULE.minSteps,
      nested: isBool(r.nested) ? r.nested : DEFAULT_APPROVAL_RULE.nested,
      parallel: isBool(r.parallel) ? r.parallel : DEFAULT_APPROVAL_RULE.parallel,
      userSteps: isBool(r.userSteps) ? r.userSteps : DEFAULT_APPROVAL_RULE.userSteps,
    }
    out.approvalRule = typeof obj.v === 'number' && obj.v >= SETTINGS_FILE_VERSION ? read : migrateV1Rule(read)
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
  panelPosition: overlay.panelPosition ?? options.panelPosition,
})

// What a newly read file weakens compared with the last read: approval or enforcement turned off, or
// an approval rule that lets more plans start without approval (a higher step count, or a condition
// switched off). Shown as a toast, so a file changed outside the page, for example by Claude's own
// tools, never weakens a guard silently. A missing rule counts as the default; 0 and 1 steps both
// mean every plan waits.
export const guardsWeakened = (before: SettingsOverlay, after: SettingsOverlay): string[] => {
  const out: string[] = []
  if (after.approval === false && before.approval !== false) out.push('turned approval off')
  if (after.enforce === false && before.enforce !== false) out.push('turned plan enforcement off')
  const was = before.approvalRule ?? DEFAULT_APPROVAL_RULE
  const now = after.approvalRule ?? DEFAULT_APPROVAL_RULE
  if (
    Math.max(now.minSteps, 1) > Math.max(was.minSteps, 1) ||
    (was.nested && !now.nested) ||
    (was.parallel && !now.parallel) ||
    (was.userSteps && !now.userSteps)
  ) {
    out.push('loosened the approval rule')
  }

  return out
}

export const weakenedText = (parts: string[]): string => `todo-list: the viewer settings ${parts.join(' and ')}.`
