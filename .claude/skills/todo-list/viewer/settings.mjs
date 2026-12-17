// The viewer's settings file, <config>/todo-list/settings.json (beside viewer.json). The plugin reads
// it at session start, at each prompt and before a plan change decides approval. This file is the JS
// twin of hooks/settings-file.ts: the same keys, the same checks, the same clamp.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const SETTINGS_VERSION = 2
export const MAX_MIN_STEPS = 50
export const DEFAULT_SETTINGS = {
  approval: true,
  approvalRule: { minSteps: 10, nested: false, parallel: false, userSteps: false },
  enforce: true,
  openBuilder: true,
  autoOpenPane: false,
  panelPosition: 'auto',
}

const isBool = value => typeof value === 'boolean'
const isPlain = value => typeof value === 'object' && value !== null && !Array.isArray(value)

// An integer 0..50, or undefined for anything that is not a finite number.
export const clampMinSteps = value => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined

  return Math.min(MAX_MIN_STEPS, Math.max(0, Math.trunc(value)))
}

// Keeps only the known keys with the right types. Inside approvalRule a missing or invalid key takes
// its default. Anything else is dropped, so the plugin option applies for it.
export const sanitizeSettings = raw => {
  const out = {}
  if (!isPlain(raw)) return out
  for (const key of ['approval', 'enforce', 'openBuilder', 'autoOpenPane']) {
    if (isBool(raw[key])) out[key] = raw[key]
  }
  if (raw.panelPosition === 'auto' || raw.panelPosition === 'bottom') out.panelPosition = raw.panelPosition
  if (isPlain(raw.approvalRule)) {
    const rule = raw.approvalRule
    const base = DEFAULT_SETTINGS.approvalRule
    out.approvalRule = {
      minSteps: clampMinSteps(rule.minSteps) ?? base.minSteps,
      nested: isBool(rule.nested) ? rule.nested : base.nested,
      parallel: isBool(rule.parallel) ? rule.parallel : base.parallel,
      userSteps: isBool(rule.userSteps) ? rule.userSteps : base.userSteps,
    }
  }

  return out
}

// Version 1 files saved the old defaults (nested, parallel and user-step triggers on, 5 steps) along with the rule.
// Turn the triggers off and raise a step count of 5 or more to at least 10; a lower count was a deliberate choice.
// Runs on the file read only: the page's POST body carries no version.
export const migrateV1Rule = rule => ({
  minSteps: rule.minSteps < 5 ? rule.minSteps : Math.max(rule.minSteps, DEFAULT_SETTINGS.approvalRule.minSteps),
  nested: false,
  parallel: false,
  userSteps: false,
})

export const parseSettings = text => {
  try {
    const raw = JSON.parse(text)
    const out = sanitizeSettings(raw)
    const current = isPlain(raw) && typeof raw.v === 'number' && raw.v >= SETTINGS_VERSION
    if (out.approvalRule && !current) out.approvalRule = migrateV1Rule(out.approvalRule)

    return out
  } catch {
    return {}
  }
}

export const settingsFile = dir => path.join(path.dirname(dir), 'settings.json')

// The stored values; a missing or unreadable file gives none.
export const readSettings = dir => {
  try {
    return parseSettings(fs.readFileSync(settingsFile(dir), 'utf8'))
  } catch {
    return {}
  }
}

// Validates, then writes through a temp file in the same folder (mode 0600) and a rename, so the plugin
// never reads a half-written file. Returns the stored values.
export const writeSettings = (dir, raw) => {
  const values = sanitizeSettings(raw)
  const file = settingsFile(dir)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = path.join(path.dirname(file), `.settings.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(temp, `${JSON.stringify({ v: SETTINGS_VERSION, ...values })}\n`, { mode: 0o600, flag: 'wx' })
    fs.chmodSync(temp, 0o600)
    fs.renameSync(temp, file)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }

  return values
}
