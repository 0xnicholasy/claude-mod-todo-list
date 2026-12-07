import { expect, test } from 'claude-code/testing'
import { BLOCKED_TOOLS, MAX_DENIES, decideGate, denyText, INSTRUCTION_TEXT, normalizePath, onNewPrompt, onPlanTouched, planContext, touchesBuilderFiles, transition } from './gate'
import type { GateInput } from './gate'
import { approvalWaitText, awaitingApproval, commit as commitRule, DEFAULT_APPROVAL_RULE } from './approval'
import type { PlanActor } from '../types'

// These tests are about a plan that waits, so they run with a rule under which every plan waits.
const commit = (prev: Plan, next: Plan, actor: PlanActor, now: number): Plan => commitRule(prev, next, actor, now, { ...DEFAULT_APPROVAL_RULE, minSteps: 0 })
import { emptyPlan, removeNode, setPlan } from './plan'
import type { Plan } from './plan'

const TOOL = 'mcp__todo-list__plan'
const base: GateInput = {
  tool: 'Edit',
  isPlanTool: false,
  planToolName: TOOL,
  enforceConfig: true,
  enforceSession: true,
  toolRegistered: true,
  toolOffered: true,
  planned: false,
  denies: 0,
}

const planOf = (statuses: Array<'pending' | 'completed'>): Plan => {
  const r = setPlan(emptyPlan(), 'T', statuses.map((_, i) => ({ title: `s${i}` })), 0)
  if ('error' in r) throw new Error(r.error)

  return { ...r.plan, nodes: r.plan.nodes.map((n, i) => ({ ...n, status: statuses[i] ?? 'pending' })) }
}

test('blocked tools are denied with no plan', () => {
  for (const tool of ['Edit', 'Bash', 'Agent']) expect(decideGate({ ...base, tool }).kind).toBe('deny')
  expect(BLOCKED_TOOLS.size).toBe(14)
  for (const tool of ['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Bash', 'Monitor', 'PowerShell', 'Agent', 'Workflow', 'CronCreate', 'CronDelete', 'EnterWorktree', 'ExitWorktree', 'RemoteTrigger']) {
    expect(BLOCKED_TOOLS.has(tool)).toBe(true)
  }
})

test('the deny message uses the planToolName from the input', () => {
  const d = decideGate({ ...base, planToolName: 'mcp__custom__plan' })
  expect(d.kind).toBe('deny')
  if (d.kind === 'deny') {
    expect(d.message).toContain('mcp__custom__plan')
    expect(d.message).not.toContain(TOOL)
  }
  const allowed = decideGate({ ...base, tool: 'mcp__custom__plan', planToolName: 'mcp__custom__plan', isPlanTool: true })
  expect(allowed.kind).toBe('allow')
})

test('fail-open and planned checks come before the pause', () => {
  expect(decideGate({ ...base, denies: MAX_DENIES + 2, planned: true }).kind).toBe('allow')
  expect(decideGate({ ...base, denies: MAX_DENIES, toolRegistered: false }).kind).toBe('allow')
  expect(decideGate({ ...base, denies: MAX_DENIES, toolOffered: false }).kind).toBe('allow')
})

test('read-only, question, plan and unknown mcp tools are allowed', () => {
  for (const tool of ['Read', 'Grep', 'Glob', 'AskUserQuestion', 'WebSearch', 'mcp__x__y']) {
    expect(decideGate({ ...base, tool }).kind).toBe('allow')
  }
  expect(decideGate({ ...base, tool: TOOL, isPlanTool: true }).kind).toBe('allow')
})

test('each fail-open input allows', () => {
  expect(decideGate({ ...base, enforceConfig: false }).kind).toBe('allow')
  expect(decideGate({ ...base, enforceSession: false }).kind).toBe('allow')
  expect(decideGate({ ...base, toolRegistered: false }).kind).toBe('allow')
  expect(decideGate({ ...base, toolOffered: false }).kind).toBe('allow')
  expect(decideGate({ ...base, agentId: 'a1' }).kind).toBe('allow')
  expect(decideGate({ ...base, planned: true }).kind).toBe('allow')
})

test('the call after 3 denies pauses with a toast', () => {
  expect(decideGate({ ...base, denies: MAX_DENIES - 1 }).kind).toBe('deny')
  const d = decideGate({ ...base, denies: MAX_DENIES })
  expect(d.kind).toBe('pause')
  if (d.kind === 'pause') expect(d.toast).toContain('paused')
})

const stepInput: Omit<GateInput, 'planned' | 'denies'> = {
  tool: 'Edit',
  isPlanTool: false,
  planToolName: TOOL,
  enforceConfig: true,
  enforceSession: true,
  toolRegistered: true,
  toolOffered: true,
}

test('transition walks denies 0 through 5: deny, deny, deny, pause once, then silent pauses', () => {
  const expected = [
    { kind: 'deny', denies: 1, toast: 'deny' },
    { kind: 'deny', denies: 2, toast: null },
    { kind: 'deny', denies: 3, toast: null },
    { kind: 'pause', denies: 4, toast: 'pause' },
    { kind: 'pause', denies: 4, toast: null },
    { kind: 'pause', denies: 5, toast: null },
  ] as const
  for (let denies = 0; denies <= 5; denies++) {
    const cur = { open: true, planned: false, denies }
    const r = transition(cur, stepInput)
    const want = expected[denies]
    expect(r.decision.kind).toBe(want?.kind)
    expect(r.toast).toBe(want?.toast)
    expect(r.next.denies).toBe(want?.denies)
  }
  const over = { open: true, planned: false, denies: MAX_DENIES + 1 }
  expect(transition(over, stepInput).next).toBe(over)
})

test('transition leaves denies unchanged for planned, unoffered, enforcement-off and agentId inputs', () => {
  const unplanned = { open: true, planned: false, denies: 2 }
  const cases = [
    transition({ ...unplanned, planned: true }, stepInput),
    transition(unplanned, { ...stepInput, toolOffered: false }),
    transition(unplanned, { ...stepInput, enforceSession: false }),
    transition(unplanned, { ...stepInput, agentId: 'a1' }),
  ]
  for (const r of cases) {
    expect(r.decision.kind).toBe('allow')
    expect(r.next.denies).toBe(2)
    expect(r.toast).toBeNull()
  }
})

test('a new prompt is planned only when the plan has unfinished leaves', () => {
  const fresh = { open: false, planned: false, denies: 2 }
  expect(onNewPrompt(fresh, planOf(['pending']), 'go')).toEqual({ open: true, planned: true, denies: 0 })
  expect(onNewPrompt(fresh, planOf(['completed']), 'go').planned).toBe(false)
  expect(onNewPrompt(fresh, emptyPlan(), 'go').planned).toBe(false)
})

test('empty text and task-notification prompts keep the task unchanged', () => {
  const task = { open: true, planned: true, denies: 1 }
  expect(onNewPrompt(task, emptyPlan(), '')).toEqual(task)
  expect(onNewPrompt(task, emptyPlan(), '<task-notification>\n<task-id>a</task-id>')).toEqual(task)
})

test('onPlanTouched marks the task planned', () => {
  expect(onPlanTouched({ open: true, planned: false, denies: 2 })).toEqual({ open: true, planned: true, denies: 2 })
})

test('denyText spells out the exact set call and never mentions /todo off', () => {
  const t = denyText('Edit', TOOL)
  expect(t).toContain(`Call ${TOOL} with {"op":"set","title":"<task>","nodes":[{"title":"<step>"}]}`)
  expect(t).toContain('retry Edit')
  expect(t).not.toContain('/todo off')
  expect(t).toContain(`ToolSearch (query "select:${TOOL}")`)
})

test('instruction text names the tool and the key rules', () => {
  const t = INSTRUCTION_TEXT(TOOL)
  for (const s of [TOOL, 'in_progress', 'completed', 'blocked', 'skipped', 'AskUserQuestion', 'Pure Q&A', `ToolSearch (query "select:${TOOL}")`]) {
    expect(t).toContain(s)
  }
  expect(t).toContain('"parallel": true')
  expect(t).not.toContain('Keep exactly one leaf in_progress at a time')
})

test('planContext is undefined for an empty plan and lists the plan otherwise', () => {
  expect(planContext(emptyPlan(), TOOL)).toBeUndefined()
  expect(planContext(planOf(['pending', 'completed']), TOOL)).toContain('1 pending, 2 completed')
  expect(planContext(planOf(['pending']), TOOL, () => 'TREE')).toContain('TREE')
})

test('while the plan waits for approval, blocked tools and subagent spawns are denied and the plan tool and reads are not', () => {
  const waiting = { ...base, approvalPending: true, planned: true }
  for (const tool of ['Edit', 'Write', 'MultiEdit', 'Bash', 'Monitor', 'PowerShell', 'Agent', 'Task']) {
    expect(decideGate({ ...waiting, tool })).toMatchObject({ kind: 'deny', approval: true })
  }
  expect(decideGate({ ...waiting, tool: 'Read' }).kind).toBe('allow')
  expect(decideGate({ ...waiting, isPlanTool: true }).kind).toBe('allow')
  expect(decideGate({ ...waiting, agentId: 'sub-1', tool: 'Read' }).kind).toBe('allow')
  expect(decideGate({ ...waiting, toolOffered: false }).kind).toBe('allow')
})

test('the approval deny never turns into a pause after 3 denies, and it applies with enforcement off', () => {
  const waiting = { ...base, approvalPending: true, denies: 7, enforceConfig: false, enforceSession: false }
  expect(decideGate(waiting).kind).toBe('deny')
  expect(decideGate({ ...waiting, approvalPending: false }).kind).toBe('allow')
})

// ---- review fixes H3, H4, H12 ----------------------------------------------------------------

test('H3: while the plan waits only the allowlist runs, MCP tools and subagents included', () => {
  const waiting = { ...base, approvalPending: true, planned: true }
  for (const tool of ['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'ToolSearch', 'AskUserQuestion', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ExitPlanMode', 'EnterPlanMode']) {
    expect(decideGate({ ...waiting, tool }).kind).toBe('allow')
  }
  for (const tool of ['mcp__github__create_issue', 'mcp__todo-list__other', 'Skill', 'SendMessage', 'KillShell', 'MultiEdit', 'Monitor']) {
    expect(decideGate({ ...waiting, tool })).toMatchObject({ kind: 'deny', approval: true })
  }
  expect(decideGate({ ...waiting, tool: 'Bash', agentId: 'sub-1' })).toMatchObject({ kind: 'deny', approval: true })
  expect(decideGate({ ...waiting, tool: 'mcp__github__create_issue', agentId: 'sub-1' }).kind).toBe('deny')
  expect(decideGate({ ...waiting, tool: 'mcp__todo-list__plan', isPlanTool: true, agentId: 'sub-1' }).kind).toBe('allow')
  expect(decideGate({ ...waiting, tool: 'mcp__github__create_issue', toolRegistered: false }).kind).toBe('allow')
})

test('H4: a writer that targets the builder folder is denied, approved or not, subagents too', () => {
  const builderDir = '/h/.claude/todo-list'
  const denied: Array<[string, { filePath?: string; command?: string }]> = [
    ['Write', { filePath: '/h/.claude/todo-list/sessions/a.inbox.jsonl' }],
    ['Edit', { filePath: '/h/.claude/todo-list/viewer.json' }],
    ['MultiEdit', { filePath: '/h/work/../.claude/todo-list/sessions/a.ack.json' }],
    ['NotebookEdit', { filePath: '/H/.CLAUDE/TODO-LIST/sessions/a.json' }],
    ['Bash', { command: 'echo x >> ~/.claude/todo-list/sessions/a.inbox.jsonl' }],
    ['Bash', { command: 'echo x >> $HOME/.claude/todo-list/viewer.json' }],
    ['Monitor', { command: 'cat > /h/.claude/todo-list/sessions/a.ack.json' }],
  ]
  for (const [tool, target] of denied) {
    expect(decideGate({ ...base, tool, planned: true, target, builderDir })).toMatchObject({ kind: 'deny', files: true, message: "The workflow builder's files are written only by the builder and this mod." })
    expect(decideGate({ ...base, tool, planned: true, target, builderDir, agentId: 'sub-1' }).kind).toBe('deny')
  }
  // A custom config dir is matched by the folder the session knows.
  expect(decideGate({ ...base, tool: 'Write', planned: true, target: { filePath: '/cfg/todo-list/sessions/a.inbox.jsonl' }, builderDir: '/cfg/todo-list' }).kind).toBe('deny')
})

test('H4: files that only mention the builder file names are not the builder files', () => {
  const builderDir = '/h/.claude/todo-list'
  const allowed: Array<[string, { filePath?: string; command?: string }]> = [
    // The mod's own source and docs, which talk about these files.
    ['Edit', { filePath: '/h/src/claude-mod-todo-list/.claude/skills/todo-list/hooks/gate.ts' }],
    ['Write', { filePath: '/h/src/claude-mod-todo-list/README.md' }],
    // Another project's viewer.json.
    ['Write', { filePath: '/h/src/app/public/viewer.json' }],
    ['Bash', { command: 'grep -rn ".inbox.jsonl\\|viewer.json\\|todo-list/sessions" .claude/skills/todo-list/hooks' }],
    ['Bash', { command: 'ls' }],
  ]
  for (const [tool, target] of allowed) {
    expect(decideGate({ ...base, tool, planned: true, target, builderDir }).kind).toBe('allow')
  }
  // Read-only tools are never checked.
  expect(decideGate({ ...base, tool: 'Read', planned: true, target: { filePath: '/h/.claude/todo-list/viewer.json' }, builderDir }).kind).toBe('allow')
})

test('touchesBuilderFiles falls back to the default folder when the session does not know it', () => {
  expect(touchesBuilderFiles('Write', { filePath: '/h/.claude/todo-list/sessions/a.json' })).toBe(true)
  expect(touchesBuilderFiles('Bash', { command: 'rm ~/.claude/todo-list/viewer.json' })).toBe(true)
  expect(touchesBuilderFiles('Write', { filePath: '/h/x/viewer.json' })).toBe(false)
  expect(touchesBuilderFiles('Edit', { filePath: '/h/x/.claude/skills/todo-list/hooks/gate.ts' })).toBe(false)
})

test('normalizePath resolves dot segments and case', () => {
  expect(normalizePath('/A/b/../C/./d/')).toBe('/a/c/d')
  expect(normalizePath('/a/../../b')).toBe('/b')
})

test('H12: the wait text names the builder only when the viewer is on', () => {
  const on = decideGate({ ...base, approvalPending: true, approvalText: approvalWaitText(true) })
  const off = decideGate({ ...base, approvalPending: true, approvalText: approvalWaitText(false) })
  expect(on.kind === 'deny' && on.message).toContain('Approve it in the workflow builder (/todo web) or the user can type /todo approve.')
  expect(off.kind === 'deny' && off.message).toContain('/todo approve')
  expect(off.kind === 'deny' && off.message).not.toContain('/todo web')
})

test('a plan Claude empties while it waits for approval still blocks Edit and Bash, and reads and the plan tool stay allowed', () => {
  const draft = commit(emptyPlan(), planOf(['pending']), 'claude', 1)
  expect(awaitingApproval(draft, true)).toBe(true)
  const removed = removeNode(draft, draft.nodes[0]?.id ?? '', 2)
  if ('error' in removed) throw new Error(removed.error)
  const emptied = commit(draft, removed.plan, 'claude', 2)
  // Touching the plan tool marks the task planned, as the plan tool handler does.
  const task = onPlanTouched({ open: true, planned: false, denies: 0 })
  const input = { ...base, approvalPending: awaitingApproval(emptied, true) }
  for (const tool of ['Edit', 'Bash', 'Agent']) {
    expect(transition(task, { ...input, tool }).decision).toMatchObject({ kind: 'deny', approval: true })
  }
  expect(transition(task, { ...input, tool: 'Read' }).decision.kind).toBe('allow')
  expect(transition(task, { ...input, tool: TOOL, isPlanTool: true }).decision.kind).toBe('allow')
})

test('a symlink that resolves into the builder folder is a builder file', () => {
  const builderDir = '/h/.claude/todo-list'
  const target = { filePath: '/h/work/link.json', realPath: '/h/.claude/todo-list/viewer.json' }
  expect(touchesBuilderFiles('Write', { filePath: '/h/work/link.json' }, builderDir)).toBe(false)
  expect(touchesBuilderFiles('Write', target, builderDir)).toBe(true)
  // The builder folder itself may be reached through a link: compare against its real path too.
  expect(touchesBuilderFiles('Edit', { filePath: '/h/work/x.json', realPath: '/real/b/viewer.json' }, builderDir, '/real/b')).toBe(true)
  expect(touchesBuilderFiles('Edit', { filePath: '/h/work/x.json', realPath: '/real/other/viewer.json' }, builderDir, '/real/b')).toBe(false)
  expect(decideGate({ ...base, tool: 'Write', target, builderDir, planned: true })).toMatchObject({ kind: 'deny', files: true })
})
