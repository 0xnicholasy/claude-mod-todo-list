// Pure approval logic: when the user's sign-off is required, which changes put the plan back to
// 'draft', and how the user approves. No `$` here: register.tsx reads and writes the atoms.
//
// A change is judged by comparing the plan before and after, not by naming the op, so the plan tool,
// the task mirrors and the user's edits all go through `commit`.
import type { Plan, PlanActor, PlanApproval, PlanNode } from '../types'

export const STALE_REV_TEXT = 'The plan changed since you looked; review it again.'
export const NO_PLAN_TEXT = 'There is no plan to approve.'

export const NO_APPROVAL: PlanApproval = { state: 'none', approvedRev: 0, approvedAt: 0 }

// Approval is required when the option and the session switch are on and a person is at the
// session. A headless, `-p` or unattended run is exempt and counts as approved.
export const approvalRequired = (input: { config: boolean; session: boolean; interactive: boolean }): boolean =>
  input.config && input.session && input.interactive

// True while Claude must wait: approval is required and the plan is a draft.
// `plan.approval` can be missing on an atom an older version wrote, so it is read through this.
export const approvalOf = (plan: Plan): PlanApproval => plan.approval ?? NO_APPROVAL

export const awaitingApproval = (plan: Plan, required: boolean): boolean => required && approvalOf(plan).state === 'draft'

// What the user signs off on: the plan title and, per node, everything except status, note,
// activeForm and timestamps. Nodes mirrored from TodoWrite or Task* are compared by their titles
// only (their ids change on every mirror), so a mirror that only changes statuses is not a content
// change, while one that adds or removes a step is.
const contentSig = (plan: Plan): string => {
  const own = plan.nodes
    .filter(n => n.source === 'plan')
    .map(n => [n.id, n.parentId, n.title, n.detail ?? '', n.doneWhen ?? '', n.owner ?? 'claude', n.parallel === true, n.order ?? 0])
  const mirrored = plan.nodes
    .filter(n => n.source !== 'plan')
    .map(n => `${n.source}:${n.title}`)
    .sort()

  return JSON.stringify([plan.title, own, mirrored])
}

// Everything that is plan state, ignoring timestamps: an op that changes none of it is no change.
const fullSig = (plan: Plan): string =>
  JSON.stringify([plan.title, plan.nodes.map(({ updatedAt: _updatedAt, ...rest }) => rest)])

export const contentChanged = (prev: Plan, next: Plan): boolean => contentSig(prev) !== contentSig(next)

// Whether `next` only adds steps to `prev`: every plan step of `prev` is still there with the same
// content, and mirrored steps (compared by title) only gained. A step's own how, done-when and owner may
// change only by a split: the step was a leaf, became a group with no own work, and a new sub-step with
// its title carries exactly the work it had. Anything else that rewrites them voids the approval.
const pureAdd = (prev: Plan, next: Plan): boolean => {
  if (prev.title !== next.title) return false
  const groupsOf = (plan: Plan): Set<string> => new Set(plan.nodes.map(n => n.parentId).filter((id): id is string => id !== null))
  const wasGroup = groupsOf(prev)
  const isGroup = groupsOf(next)
  const prevIds = new Set(prev.nodes.map(n => n.id))
  const place = (n: PlanNode): string => JSON.stringify([n.id, n.parentId, n.title, n.parallel === true, n.order ?? 0])
  const work = (n: Pick<PlanNode, 'detail' | 'doneWhen' | 'owner'>): string => JSON.stringify([n.detail ?? '', n.doneWhen ?? '', n.owner ?? 'claude'])
  const nextOwn = new Map(next.nodes.filter(n => n.source === 'plan').map(n => [n.id, n]))
  for (const n of prev.nodes.filter(x => x.source === 'plan')) {
    const m = nextOwn.get(n.id)
    if (m === undefined || place(m) !== place(n)) return false
    if (work(m) === work(n)) continue
    const split =
      !wasGroup.has(n.id) &&
      isGroup.has(n.id) &&
      work(m) === work({}) &&
      next.nodes.some(c => c.parentId === n.id && !prevIds.has(c.id) && c.title === n.title && work(c) === work(n))
    if (!split) return false
  }
  const left = new Map<string, number>()
  for (const n of prev.nodes.filter(x => x.source !== 'plan')) left.set(`${n.source}:${n.title}`, (left.get(`${n.source}:${n.title}`) ?? 0) + 1)
  for (const n of next.nodes.filter(x => x.source !== 'plan')) {
    const key = `${n.source}:${n.title}`
    left.set(key, (left.get(key) ?? 0) - 1)
  }

  return [...left.values()].every(v => v <= 0)
}

// Marks the steps `next` added over `prev`: plan steps by id, mirrored steps by title.
const markAdded = (prev: Plan, next: Plan): PlanNode[] => {
  const known = new Set(prev.nodes.filter(n => n.source === 'plan').map(n => n.id))
  const seen = new Map<string, number>()
  for (const n of prev.nodes.filter(x => x.source !== 'plan')) seen.set(`${n.source}:${n.title}`, (seen.get(`${n.source}:${n.title}`) ?? 0) + 1)

  return next.nodes.map(n => {
    if (n.source === 'plan') return known.has(n.id) ? n : { ...n, addedAfterApproval: true }
    const key = `${n.source}:${n.title}`
    const have = seen.get(key) ?? 0
    if (have > 0) {
      seen.set(key, have - 1)

      return n
    }

    return { ...n, addedAfterApproval: true }
  })
}

// Records a change made by `actor`: bumps `rev` when anything changed and sets the approval state.
// - Claude changing content (structure, title, how, done when, owner, parallel) makes a draft;
//   status, note and activeForm changes do not. Once the plan is approved, Claude only ADDING steps
//   keeps the approval; the new steps carry `addedAfterApproval` until the user approves again.
// - The user never changes an approval state, except that a first plan the user writes is theirs and
//   counts as approved, and an emptied plan goes back to 'none'.
// - An emptied plan goes back to 'none' only when the USER emptied it. Claude emptying a draft keeps
//   it a draft (an empty draft still waits for approval and keeps the gate shut), so Claude cannot
//   clear the wait by itself; Claude emptying an approved plan resets it, and the next plan Claude
//   writes is a draft again.
// - `lastClaudeRev` is the revision of Claude's latest change; the user may approve any revision from
//   there on. `userEdited` stays set once the user changed the plan.
// Returns `prev` itself when nothing changed.
export type ApprovalRule = { minSteps: number; nested: boolean; parallel: boolean; userSteps: boolean }

export const DEFAULT_APPROVAL_RULE: ApprovalRule = { minSteps: 10, nested: false, parallel: false, userSteps: false }

// True when the plan is complicated enough to wait for the user. minSteps counts work steps (leaf
// nodes; group headings do not count), mirrored TodoWrite/Task steps included, so a long task list
// cannot skip the wait by arriving through TodoWrite. The nested, parallel and user-step triggers read
// Claude's own plan steps only and are off by default. minSteps 0 or 1 makes every non-empty plan wait.
export const needsApproval = (plan: Plan, rule: ApprovalRule): boolean => {
  if (plan.nodes.length === 0) return false
  const groups = new Set(plan.nodes.map(n => n.parentId).filter((id): id is string => id !== null))
  const workSteps = plan.nodes.filter(n => !groups.has(n.id)).length
  if (workSteps >= rule.minSteps) return true
  const own = plan.nodes.filter(n => n.source === 'plan')
  if (rule.nested && own.some(n => n.parentId !== null)) return true
  if (rule.parallel && own.some(n => n.parallel === true)) return true

  return rule.userSteps && own.some(n => n.owner === 'user' || n.owner === 'both')
}

export const commit = (prev: Plan, next: Plan, actor: PlanActor, now: number, rule: ApprovalRule = DEFAULT_APPROVAL_RULE): Plan => {
  if (fullSig(prev) === fullSig(next)) return prev
  const rev = (prev.rev ?? 0) + 1
  const was = approvalOf(prev)
  let approval: PlanApproval = was
  let nodes = next.nodes
  if (next.nodes.length === 0) approval = actor === 'claude' && was.state === 'draft' ? was : NO_APPROVAL
  else if (actor === 'claude' && (contentChanged(prev, next) || was.state === 'none')) {
    const big = needsApproval(next, rule)
    if (was.state === 'approved' && was.auto === true) {
      // Approved by the rule, not by the user: it stays approved only while it still needs no approval.
      approval = big ? { state: 'draft', approvedRev: was.approvedRev, approvedAt: was.approvedAt } : { state: 'approved', approvedRev: rev, approvedAt: now, auto: true }
    } else if (was.state === 'approved' && pureAdd(prev, next)) nodes = markAdded(prev, next)
    else if (big) approval = { state: 'draft', approvedRev: was.approvedRev, approvedAt: was.approvedAt }
    else approval = { state: 'approved', approvedRev: rev, approvedAt: now, auto: true }
  } else if (was.state === 'none') approval = { state: 'approved', approvedRev: rev, approvedAt: now }

  return {
    ...next,
    nodes,
    rev,
    approval,
    ...(actor === 'claude' ? { lastClaudeRev: rev } : next.nodes.length > 0 ? { userEdited: true } : {}),
  }
}

export type ApproveResult = { plan: Plan; changed: boolean } | { error: string }

// The user approves revision `rev`. Rejected when Claude changed the plan after that revision.
export const approvePlan = (plan: Plan, rev: number, now: number): ApproveResult => {
  if (plan.nodes.length === 0) return { error: NO_PLAN_TEXT }
  // The user may approve any revision from Claude's latest change on: their own edits since do not
  // make what they looked at stale.
  if (rev < (plan.lastClaudeRev ?? 0) || rev > plan.rev) return { error: STALE_REV_TEXT }
  if (approvalOf(plan).state === 'approved') return { plan, changed: false }
  const nodes = plan.nodes.map(n => {
    if (n.addedAfterApproval !== true) return n
    const rest = { ...n }
    delete rest.addedAfterApproval

    return rest
  })

  return { plan: { ...plan, nodes, approval: { state: 'approved', approvedRev: plan.rev, approvedAt: now } }, changed: true }
}

// Appended to the plan tool's answer while the plan is a draft that needs the user.
const HOW_TO_APPROVE = 'Approve it in the workflow builder (/todo web) or the user can type /todo approve.'
const HOW_TO_APPROVE_NO_VIEWER = 'The user can approve it by typing /todo approve.'

// What Claude is told while the plan waits. The builder is named only when the web viewer is on.
// An empty draft (Claude emptied a plan that was waiting) has nothing to approve: it names the ways out.
export const approvalWaitText = (webViewer: boolean, empty = false): string =>
  empty
    ? 'The plan is empty and still waits for the user, so the work stays blocked. Write a new plan with op "set", then end your turn and ask the user to approve it. The user can also type /todo clear to drop the empty plan.'
    : `The plan is waiting for the user's approval. Do not start the work. End your turn now: summarize the plan in one or two lines and ask the user to review and approve it. ${webViewer ? HOW_TO_APPROVE : HOW_TO_APPROVE_NO_VIEWER}`

export const AUTO_APPROVED_TEXT = 'This plan needs no approval from the user. Start the work now.'

export const DRAFT_TOOL_NOTE = approvalWaitText(true)

export const approvedPromptText = (rev: number, planText: string): string => {
  const head = `I approved the plan (rev ${rev}) in the workflow builder. Start the work now and follow it.`

  return planText === '' ? head : `${head}\n\n${planText}`
}
