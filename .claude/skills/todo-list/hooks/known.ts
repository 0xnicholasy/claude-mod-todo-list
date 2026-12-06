import type { Plan } from '../types'
import { QUOTE_CHARS } from './edits'
import { currentNode } from './plan'
import { formatForModel } from './plan-tool'
import { clean } from './sanitize'

// What the model has already been shown of the plan. The plan tree is resent only when it differs from the
// last text the model received in full, so an unchanged plan costs nothing on the next prompt.

// A short stable hash (FNV-1a, 32 bit, base 36) of the plan text the model was given. Not for security:
// it only tells "same text" from "other text".
export const fingerprint = (text: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }

  return `${text.length.toString(36)}-${(h >>> 0).toString(36)}`
}

// True when the plan text must be sent: the model has not been shown this exact text since the last reset.
export const shouldSendPlan = (current: string, stored: string | null): boolean => stored === null || stored !== current

// Whether a change from `before` to `after` shows in the plan text only through the tree: ids renumbered,
// nodes added, removed or moved, or a how / done-when text changed. A status, title, owner or note edit is
// fully named by the change list, so the model needs no tree for it.
// True when the edit change list ("changed how of 2", "set status of 1 to completed") does not tell the model
// enough to keep its copy of the plan: steps added, removed or moved (ids shift), a how, done-when or note text
// changed (the list names the field, not the text), a title the list cuts short (longer than QUOTE_CHARS), or
// another current step (the tree prints how and done-when for the current step only).
// The ids of the steps the model's tree lists. A finished subtree is one line, so its inner steps are absent.
// Only a step's header line starts with an id and a bracketed status; how and done-when lines start with a label.
const HEADER_ID = /^ *(\d+(?:\.\d+)*) \[/gm
const listedIds = (plan: Plan): Set<string> => new Set([...formatForModel(plan).matchAll(HEADER_ID)].map(m => m[1] ?? ''))

export const needsTree = (before: Plan, after: Plan): boolean => {
  if (before.title !== after.title && clean(after.title).length > QUOTE_CHARS) return true
  if (before.nodes.length !== after.nodes.length) return true
  for (const [i, a] of after.nodes.entries()) {
    const b = before.nodes[i]
    if (b === undefined || b.id !== a.id || b.parentId !== a.parentId) return true
    if (b.detail !== a.detail || b.doneWhen !== a.doneWhen || b.note !== a.note) return true
    if (b.title !== a.title && clean(a.title).length > QUOTE_CHARS) return true
  }

  if (currentNode(before)?.id !== currentNode(after)?.id) return true
  // A step reopened or finished inside a collapsed subtree changes which steps the tree lists, though the current step stays.
  const was = listedIds(before)
  const now = listedIds(after)

  return was.size !== now.size || [...now].some(id => !was.has(id))
}
