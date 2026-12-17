import type { CommandRunInput, EngineInterface, On, UiCopyResult } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'
import { denyText } from './gate'
import { DROPPED_NOT_MIRRORED, DROPPED_UNRECOGNISED } from './ingest'
import { DEFAULT_ACCENT } from './tree'

// The plan tool is called by its literal name: $.tool.register is not available under
// `claude plugin test` (T01 Q9), and the hooks match this name whether or not registration ran.
// The test engine `$` has no `state`, and a test hook may not read the plugin's atoms, so every
// assertion goes through what the hooks return, the status line and the pane.
const DEFAULT_COLOR = `"color":"${DEFAULT_ACCENT}"`
const TOOL = 'mcp__todo-list__plan' as const
const INSTRUCTION_ID = 'todo-list:plan'
const USER = { kind: 'composer' } as const

const SET = {
  tool: TOOL,
  op: 'set',
  title: 'Add README section',
  nodes: [{ title: 'Draft', children: [{ title: 'Outline' }, { title: 'Write' }] }, { title: 'Review' }],
}
// The settings file is not read with the web viewer off, so those tests run on the default rule and need a plan of 10 work steps.
const BIG_SET = { tool: TOOL, op: 'set', title: 'Big plan', nodes: Array.from({ length: 10 }, (_, i) => ({ title: `Step ${i + 1}` })) }
const SHOW = { tool: TOOL, op: 'show' }
const STRICT_SETTINGS = '{"v":2,"approvalRule":{"minSteps":5,"nested":true,"parallel":true,"userSteps":true}}'

// The tool_use_id the harness gave each main-loop call, oldest first. The end of a call is matched to
// its start by this id, so a test ends a call with the id the harness assigned (see `finish`).
let seenIds: string[] = []
const lastId = (): string => seenIds.at(-1) ?? ''

// What the host answers beneath the snapshot writer: environment variables by name, the files the
// mod wrote, and every command it ran. A test sets `env` after `setup`; the handlers read it per call.
let env: Record<string, string> = {}
let files: Array<{ path: string; text: string }> = []
// Files the mod can read back (the viewer's inbox, the ack it wrote), by path.
let disk: Record<string, string> = {}
let commands: string[][] = []
type RunResult = { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: boolean; isStderrTruncated: boolean }
const ran = (exitCode: number, stdout = '', stderr = ''): RunResult => ({ exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false })
let runResult: RunResult = ran(0)
// Programs whose launch rejects (not installed, or timed out), by name, with the error text.
let runFails: Record<string, string> = {}
// How long each coming fs.write waits before it lands, in microtask turns and in call order; an empty list means no wait.
let fsDelays: number[] = []
let fsFail = false
// No timers in the test types (types: []), so a wait is a count of microtask turns.
const turns = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i += 1) await Promise.resolve()
}
const settleLong = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await settle()
}
const TOKEN_URL = 'http://127.0.0.1:47390/?c=abcdefghij0123456789_-ABCDEF'

// The world beneath the mod: a clock, a log sink and a status recorder.
const setup = (on: On): { logs: string[]; statuses: Array<string | undefined> } => {
  const logs: string[] = []
  const statuses: Array<string | undefined> = []
  seenIds = []
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  files = []
  disk = {}
  commands = []
  runResult = ran(0)
  runFails = {}
  fsDelays = []
  fsFail = false
  mock.clock(on)
  on('session.id', async () => ({ value: 'sess-1' }))
  on('session.cwd', async () => ({ value: '/work/app' }))
  on('process.run', async (_$, e) => {
    commands.push([...e.argv])
    const [program, name] = e.argv
    if (program !== undefined && runFails[program] !== undefined) throw new Error(runFails[program])
    if (program === 'printenv') {
      const value = env[name ?? '']

      return { value: ran(value === undefined ? 1 : 0, value === undefined ? '' : `${value}\n`) }
    }
    if (program === 'uname') return { value: ran(0, 'Darwin\n') }

    return { value: runResult }
  })
  on('fs.write', async (_$, e) => {
    if (fsFail) throw new Error('disk full')
    const delay = fsDelays.shift() ?? 0
    if (delay > 0) await turns(delay)
    files.push({ path: e.path, text: e.text })
    disk[e.path] = e.text

    return { value: undefined }
  })
  // Most tests below are about the draft and approved mechanics, so unless a test writes its own settings file the
  // mod finds one with the strict rule of version 1 (small, nested, parallel and user-owned plans wait).
  const isSettings = (path: string): boolean => path.endsWith('/todo-list/settings.json')
  on('fs.exists', async (_$, e) => ({ value: disk[e.path] !== undefined || isSettings(e.path) }))
  on('fs.read', async (_$, e) => ({ value: disk[e.path] ?? (isSettings(e.path) ? STRICT_SETTINGS : '') }))
  on('tool.call', async (_$, e, next) => {
    seenIds.push(e.tool_use_id)

    return next(e)
  })
  on('ui.log', async (_$, e, next) => {
    logs.push(e.text)

    return next(e)
  })
  on('ui.status', async (_$, e, next) => {
    statuses.push(e.text)

    return next(e)
  })

  return { logs, statuses }
}

test('plan set updates the plan, the status line and returns the text tree', async ($, on) => {
  const { statuses, logs } = setup(on)
  const out = await $.tool.call(SET)
  expect(logs).toEqual([])
  expect(out.result).toContain('Plan: Add README section (0/3 done)')
  expect(out.result).toContain('1 [pending] Draft')
  expect(out.result).toContain('  1.1 [pending] Outline')
  expect(statuses).toEqual(['Plan 0/3 · Outline'])
  // The atom holds the plan: a later show returns the same tree.
  expect((await $.tool.call(SHOW)).result).toBe(out.result)
})

test('a bad plan op returns Error text and leaves the plan unchanged', async ($, on) => {
  const { statuses } = setup(on)
  const set = await $.tool.call(SET)
  const out = await $.tool.call({ tool: TOOL, op: 'update', updates: [{ id: '9', status: 'completed' }] })
  expect(String(out.result)).toMatch(/^Error:/)
  const bogus = await $.tool.call({ tool: TOOL, op: 'explode' })
  expect(String(bogus.result)).toMatch(/^Error:/)
  expect(statuses).toEqual(['Plan 0/3 · Outline'])
  expect((await $.tool.call(SHOW)).result).toBe(set.result)
})

test('a subagent plan call changes nothing', async ($, on) => {
  const { statuses } = setup(on)
  // agentId is set by the engine for a subagent loop; the object is widened to carry it.
  const subagentCall: Parameters<typeof $.tool.call>[0] & { agentId: string } = { ...SET, agentId: 'sub-1' }
  const out = await $.tool.call(subagentCall)
  expect(String(out.result)).toContain('owned by the main session')
  expect(statuses).toEqual([])
  expect(String((await $.tool.call(SHOW)).result)).toContain('No plan yet')
})

test('prompt.compose adds the plan section once, and only when the tool is offered', async ($, on) => {
  const { logs, statuses } = setup(on)
  const base = { model: 'm', promptModel: 'm', surfaces: [], outputStyle: null, traits: [] }
  on('prompt.compose', async () => ({ sections: [] }))
  const withTool = await $.prompt.compose({ ...base, tools: ['Read', TOOL] })
  const again = await $.prompt.compose({ ...base, tools: ['Read', TOOL] })
  expect(withTool.sections.filter(s => s.id === INSTRUCTION_ID)).toHaveLength(1)
  expect(again.sections.filter(s => s.id === INSTRUCTION_ID)).toHaveLength(1)
  expect(withTool.sections.find(s => s.id === INSTRUCTION_ID)?.text).toContain(TOOL)
  const without = await $.prompt.compose({ ...base, tools: ['Read', 'Bash'] })
  expect(without.sections.filter(s => s.id === INSTRUCTION_ID)).toHaveLength(0)
})

test('tool.describe pins the plan tool and leaves other tools alone', async ($, on) => {
  setup(on)
  on('tool.describe', async (_$, e) => ({ description: e.description, isDeferred: true as const }))
  const plain = await $.tool.describe({ tool: 'Read', description: 'd', provider: { plugin: 'engine', tier: 'core' } })
  expect(plain.isDeferred).toBe(true)
  const pinned = await $.tool.describe({ tool: TOOL, description: 'd', provider: { plugin: 'todo-list', tier: 'user' } })
  expect(pinned.isDeferred).toBe(false)
})

// Records the rows the mod appends to the conversation; the kit stores them beneath this hook.
const recordRows = (on: On): Array<{ type: string; content: string }> => {
  const rows: Array<{ type: string; content: string }> = []
  on('session.append', async (_$, e, next) => {
    rows.push({ type: e.message.type, content: JSON.stringify(e.message.content) })

    return next(e)
  })

  return rows
}

test('turn.start appends the plan as a user row only when the model does not hold it, and nothing for an empty plan', async ($, on) => {
  const { logs } = setup(on)
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('store.get', async () => ({ value: undefined }))
  on('prompt.submit', async (_$, e) => ({ text: e.text, context: e.context }))
  let skipNext = false
  on('session.compact', async (_$, e) => (skipNext ? { skip: 'vetoed' } : { messages: e.messages }))
  const rows = recordRows(on)
  await $.turn.start({ text: 'hello', turnId: 't1' })
  expect(rows).toEqual([])
  // The set result already gave the model the tree, so the next prompt adds nothing.
  await $.tool.call(SET)
  await $.turn.start({ text: 'continue', turnId: 't2' })
  expect(rows).toEqual([])
  // After a compaction the model may not hold it: the next prompt resends it once.
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
  await $.turn.start({ text: 'again', turnId: 't3' })
  expect(rows).toHaveLength(1)
  expect(rows[0]?.type).toBe('user')
  expect(rows[0]?.content).toContain(`update it with ${TOOL}`)
  expect(rows[0]?.content).toContain('1.2 [pending] Write')
  await $.turn.start({ text: 'and again', turnId: 't4' })
  expect(rows).toHaveLength(1)
  // A precompute installs nothing and a skip changes nothing: the model still holds the plan.
  await $.session.compact({ trigger: 'precompute', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
  await $.turn.start({ text: 'after precompute', turnId: 't5' })
  expect(rows).toHaveLength(1)
  skipNext = true
  await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
  await $.turn.start({ text: 'after skip', turnId: 't6' })
  expect(rows).toHaveLength(1)
  // The prompt itself no longer carries the plan.
  const out = await $.prompt.submit({ text: 'continue', wait: false, origin: USER })
  expect(out.context ?? []).toEqual([])
  expect(logs).toEqual([])
})

test('turn.start runs the task lifecycle without a guard failure', async ($, on) => {
  const { logs } = setup(on)
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('store.get', async () => ({ value: undefined }))
  await $.tool.call(SET)
  await $.turn.start({ text: 'next prompt', turnId: 't1' })
  expect(logs).toEqual([])
})

const todo = (args: string): CommandRunInput => ({
  command: 'todo',
  args,
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
})

test('/todo clear empties the plan and the status line; other subcommands show usage', async ($, on) => {
  const { statuses } = setup(on)
  await $.tool.call(SET)
  const bad = await $.command.run(todo('add write docs'))
  expect(bad.text).toContain('Usage: /todo')
  expect(String((await $.tool.call(SHOW)).result)).toContain('1.2 [pending] Write')
  const out = await $.command.run(todo('clear'))
  expect(out.text).toBe('Plan cleared.')
  expect(String((await $.tool.call(SHOW)).result)).toContain('No plan yet')
  expect(statuses.at(-1)).toBeUndefined()
})

// Limit: $.tool.register is not a function under `claude plugin test` (T01 Q9), so the success
// path that calls $.ui.invalidate('tool.describe') cannot run here. This pins the seam that can
// be observed: when registration fails, session.start logs it and does not invalidate.
test('session.start does not invalidate tool.describe when registration fails', async ($, on) => {
  const { logs } = setup(on)
  const invalidated: string[] = []
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('ui.invalidate', async (_$, e, next) => {
    invalidated.push(e.event)

    return next(e)
  })
  await $.session.start({ cwd: '/tmp', isInteractive: false, surface: 'terminal' })
  expect(logs.some(l => l.includes('plan tool registration failed'))).toBe(true)
  expect(invalidated).toEqual([])
})

test('/todo with no args opens the pane', async ($, on) => {
  setup(on)
  on('ui.panes', async () => ({ value: [] }))
  const opened: string[] = []
  on('ui.open', async (_$, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true as const } }
  })
  const out = await $.command.run(todo(''))
  expect(out.text).toBe('Plan pane opened.')
  expect(opened).toEqual(['todo'])
})

test('the first prompt opens an unplaced pane once, and later prompts leave it closed', { options: { autoOpenPane: true } }, async ($, on) => {
  setup(on)
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: { command: 'todo' } }))
  on('prompt.submit', async (_$, e) => ({ text: e.text, context: e.context }))
  on('ui.panes', async () => ({ value: [{ id: 'todo', title: 'Plan', isShown: true, isFocused: false, isPlaced: false }] }))
  const opened: string[] = []
  on('ui.open', async (_$, e) => {
    opened.push(e.id)

    return { value: { isPlaced: false as const, reason: 'narrow' } }
  })
  await $.session.start({ cwd: '/tmp', isInteractive: true, surface: 'terminal' })
  expect(opened).toEqual(['todo'])
  await $.prompt.submit({ text: 'one', wait: false, origin: USER })
  expect(opened).toEqual(['todo', 'todo'])
  await $.prompt.submit({ text: 'two', wait: false, origin: USER })
  expect(opened).toEqual(['todo', 'todo'])
})

test('/todo opens the pane with the dock width and a row count that fits the plan', async ($, on) => {
  setup(on)
  on('ui.panes', async () => ({ value: [] }))
  const asked: Array<{ rows?: number; columns?: number }> = []
  on('ui.open', async (_$, e) => {
    asked.push({ rows: e.rows, columns: e.columns })

    return { value: { isPlaced: true as const } }
  })
  await $.command.run(todo(''))
  await $.tool.call(SET)
  await $.command.run(todo(''))
  // An empty plan is one line, clamped up to 6; the 3-leaf plan's tree is 7 lines.
  expect(asked).toEqual([
    { rows: 6, columns: 56 },
    { rows: 8, columns: 56 },
  ])
})

test('/todo closes an open pane first so the open asks for the height the plan wants now', async ($, on) => {
  setup(on)
  const calls: string[] = []
  const pane = { id: 'todo', title: 'Plan', isShown: true, isFocused: false, isPlaced: true }
  on('ui.panes', async () => ({ value: [pane] }))
  on('ui.close', async (_$, e) => {
    calls.push(`close ${e.id}`)

    return { value: undefined }
  })
  on('ui.open', async (_$, e) => {
    calls.push(`open ${e.id} ${e.rows}`)

    return { value: { isPlaced: true as const } }
  })
  await $.tool.call(SET)
  await $.command.run(todo(''))
  expect(calls).toEqual(['close todo', 'open todo 8'])
})

test('/todo adds the fullscreen tip only on a wide main-screen layout', async ($, on) => {
  setup(on)
  on('ui.panes', async () => ({ value: [] }))
  on('ui.open', async () => ({ value: { isPlaced: true as const } }))
  const tip = 'Tip: the fullscreen layout docks this pane beside the transcript.'
  const withPresentation = (isFullscreen: boolean, columns: number): CommandRunInput => ({
    ...todo(''),
    presentation: { isFullscreen, columns },
  })
  expect((await $.command.run(withPresentation(false, 120))).text).toContain(tip)
  expect((await $.command.run(withPresentation(false, 109))).text).not.toContain(tip)
  expect((await $.command.run(withPresentation(true, 160))).text).not.toContain(tip)
})

// The tool beneath the mod: the stub stands in for the real tool and supplies the result. The
// host then raises classic.PostToolUse with that result as tool_response, which is what the mod
// mirrors from, so `finish` raises it by hand.
const stubTasks = (on: On): void => {
  on('tool.call', { tool: 'TaskCreate' }, async () => ({ result: { task: { id: '5', subject: 'Write docs' } } }))
  on('tool.call', { tool: 'TaskUpdate' }, async () => ({ result: { success: true, taskId: '5', updatedFields: ['status'] } }))
  on('classic.PostToolUse', async () => ({}))
  on('classic.PostToolUseFailure', async () => ({}))
}
const CREATE = { tool: 'TaskCreate', subject: 'Write docs', description: 'd', activeForm: 'Writing docs' } as const
const CREATED = { task: { id: '5', subject: 'Write docs' } }
const START = { tool: 'TaskUpdate', taskId: '5', status: 'in_progress' } as const
const DONE = { success: true, taskId: '5', updatedFields: ['status'] }
const finish = (
  $: Engine,
  name: string,
  input: Record<string, unknown>,
  response: unknown,
  agentId?: string,
  toolUseId: string = lastId(),
): ReturnType<Engine['classic']['PostToolUse']> =>
  $.classic.PostToolUse({
    tool_name: name,
    tool_input: input,
    tool_response: response,
    tool_use_id: toolUseId,
    ...(agentId !== undefined ? { agent_id: agentId } : {}),
  })

test('a successful TaskCreate and TaskUpdate fill and patch the tree', async ($, on) => {
  const { statuses, logs } = setup(on)
  stubTasks(on)
  const out = await $.tool.call(CREATE)
  expect(out.result).toEqual(CREATED)
  await finish($, 'TaskCreate', { subject: 'Write docs', activeForm: 'Writing docs' }, CREATED)
  // The call shows as Running, then Working when it ends, then the mirrored plan.
  expect(statuses).toEqual(['Running TaskCreate', 'Working', 'Plan 0/1 · Writing docs · Working'])
  expect(String((await $.tool.call(SHOW)).result)).toContain('1 [pending] Write docs')
  await finish($, 'TaskUpdate', { taskId: '5', status: 'in_progress' }, DONE)
  expect(String((await $.tool.call(SHOW)).result)).toContain('1 [in_progress] Write docs')
  await finish($, 'TaskUpdate', { taskId: '5', status: 'deleted' }, DONE)
  expect(String((await $.tool.call(SHOW)).result)).toContain('No plan yet')
  expect(logs).toEqual([])
})

test('task nodes survive a later plan set', async ($, on) => {
  setup(on)
  stubTasks(on)
  await finish($, 'TaskCreate', { subject: 'Write docs' }, CREATED)
  const out = await $.tool.call(SET)
  expect(String(out.result)).toContain('Write docs')
  expect(String(out.result)).toContain('Draft')
})

test('failed, subagent and unrecognised task calls change nothing', async ($, on) => {
  const { statuses, logs } = setup(on)
  stubTasks(on)
  await $.tool.call(CREATE)
  // A failed call raises PostToolUseFailure: the Running state ends and nothing is mirrored.
  await $.classic.PostToolUseFailure({ tool_name: 'TaskCreate', tool_input: { subject: 'x' }, tool_use_id: lastId(), error: 'boom' })
  await finish($, 'TaskCreate', { subject: 'Write docs' }, CREATED, 'sub-1')
  await finish($, 'TaskCreate', { subject: 'Write docs' }, { task: {} })
  expect(statuses.filter(s => s?.includes('Plan'))).toEqual([])
  // The last Working is the unrecognised main-loop call ending its (already ended) Running state.
  expect(statuses).toEqual(['Running TaskCreate', 'Working', 'Working'])
  expect(logs).toEqual(['todo-list: TaskCreate response not recognised, not mirrored'])
  expect(String((await $.tool.call(SHOW)).result)).toContain('No plan yet')
})

test('a TaskUpdate that did not succeed changes nothing', async ($, on) => {
  const { statuses } = setup(on)
  stubTasks(on)
  await $.tool.call(CREATE)
  await finish($, 'TaskCreate', { subject: 'Write docs', activeForm: 'Writing docs' }, CREATED)
  statuses.length = 0
  await $.tool.call(START)
  await finish($, 'TaskUpdate', { taskId: '5', status: 'in_progress' }, { success: false, taskId: '5' })
  // Only the activity part of the line changes; the plan part stays as it was.
  expect(statuses).toEqual(['Plan 0/1 · Writing docs · Running TaskUpdate', 'Plan 0/1 · Writing docs · Working'])
  expect(String((await $.tool.call(SHOW)).result)).toContain('1 [pending] Write docs')
})

test('a TodoWrite fills the tree with todo nodes from its response', async ($, on) => {
  const { statuses } = setup(on)
  const todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm: string }> = [
    { content: 'A', status: 'in_progress', activeForm: 'Doing A' },
    { content: 'B', status: 'pending', activeForm: 'Doing B' },
  ]
  // The real tool is absent in 2.1.289 (T01 Q6) and in `claude -p`, so the stub plays it.
  on('tool.call', { tool: 'TodoWrite' }, async () => ({ result: { oldTodos: [], newTodos: todos } }))
  on('classic.PostToolUse', async () => ({}))
  await $.tool.call({ tool: 'TodoWrite', todos })
  await finish($, 'TodoWrite', { todos }, { oldTodos: [], newTodos: todos })
  expect(statuses).toEqual(['Running TodoWrite', 'Working', 'Plan 0/2 · Doing A · Working'])
  expect(String((await $.tool.call(SHOW)).result)).toContain('2 [pending] B')
})

// Session activity (T09). Nothing answers beneath the mod under `claude plugin test`
// (T01 Q9), so each test installs the stub the event needs.
// No timers in the test types (types: []), so yield microtasks until the pending hooks parked.
const settle = async (): Promise<void> => {
  for (let i = 0; i < 200; i += 1) await Promise.resolve()
}
// setup() plus the turn.start answer that nothing beneath the mod gives.
const activitySetup = (on: On): ReturnType<typeof setup> => {
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))

  return setup(on)
}
const BASH = { tool: 'Bash', command: 'ls' } as const
const stubBash = (on: On): void => {
  on('tool.call', { tool: 'Bash' }, async () => ({ result: 'ok' }))
}
// A stub whose `next` stays pending until release() is called.
const pending = (): { wait: Promise<void>; release: () => void } => {
  let release: () => void = () => undefined
  const wait = new Promise<void>(resolve => {
    release = resolve
  })

  return { wait, release }
}

test('running a tool shows Running <tool>, and PostToolUse falls back to Working', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PostToolUse', async () => ({}))
  const gate = pending()
  on('tool.call', { tool: 'Bash' }, async () => {
    await gate.wait

    return { result: 'ok' }
  })
  await $.turn.start({ text: 'go', turnId: 't1' })
  expect(statuses.at(-1)).toBe('Working')
  const call = $.tool.call(BASH)
  await settle()
  expect(statuses.at(-1)).toBe('Running Bash')
  gate.release()
  await call
  // The call returning is not the end: the host raises PostToolUse after it.
  expect(statuses.at(-1)).toBe('Running Bash')
  await finish($, 'Bash', { command: 'ls' }, 'ok')
  expect(statuses.at(-1)).toBe('Working')
})

test('a tool that fails still ends the running state', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PostToolUseFailure', async () => ({}))
  stubBash(on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(BASH)
  expect(statuses.at(-1)).toBe('Running Bash')
  await $.classic.PostToolUseFailure({ tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: lastId(), error: 'boom' })
  expect(statuses.at(-1)).toBe('Working')
})

test('a parallel batch keeps Running until the last call ends, and an unknown id changes nothing', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PostToolUse', async () => ({}))
  on('classic.PostToolUseFailure', async () => ({}))
  on('tool.call', { tool: 'Bash' }, async () => ({ result: 'ok' }))
  on('tool.call', { tool: 'Read' }, async () => ({ result: 'ok' }))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(BASH)
  await $.tool.call({ tool: 'Read', file_path: '/x' })
  const [bashId, readId] = seenIds
  expect(bashId).toBeTruthy()
  expect(readId).toBeTruthy()
  expect(bashId).not.toBe(readId)
  expect(statuses.at(-1)).toBe('Running Read')
  // The first call ends; the second is still running.
  await finish($, 'Bash', { command: 'ls' }, 'ok', undefined, bashId)
  expect(statuses.at(-1)).toBe('Running Read')
  // A failure for an id that never started leaves the status alone.
  await $.classic.PostToolUseFailure({ tool_name: 'Read', tool_input: {}, tool_use_id: 'toolu_unknown', error: 'boom' })
  expect(statuses.at(-1)).toBe('Running Read')
  await finish($, 'Read', { file_path: '/x' }, 'ok', undefined, readId)
  expect(statuses.at(-1)).toBe('Working')
})

test('a parallel batch of the same tool keeps Running by id, so only id wiring at toolStart passes', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PostToolUse', async () => ({}))
  on('classic.PostToolUseFailure', async () => ({}))
  stubBash(on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(BASH)
  await $.tool.call(BASH)
  const [firstId, secondId] = seenIds
  expect(firstId).toBeTruthy()
  expect(secondId).toBeTruthy()
  expect(firstId).not.toBe(secondId)
  await finish($, 'Bash', { command: 'ls' }, 'ok', undefined, firstId)
  expect(statuses.at(-1)).toBe('Running Bash')
  // A failure for an id that never started must not end a Bash by its name.
  await $.classic.PostToolUseFailure({ tool_name: 'Bash', tool_input: {}, tool_use_id: 'toolu_unknown', error: 'boom' })
  expect(statuses.at(-1)).toBe('Running Bash')
  await finish($, 'Bash', { command: 'ls' }, 'ok', undefined, secondId)
  expect(statuses.at(-1)).toBe('Working')
})

test('a question closing during a running call falls back to that call, not to AskUserQuestion', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PostToolUse', async () => ({}))
  on('tool.call', { tool: 'Bash' }, async () => ({ result: 'ok' }))
  on('tool.call', { tool: 'AskUserQuestion' }, async () => ({ result: 'answered' }))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(BASH)
  const bashId = lastId()
  await $.tool.call({ tool: 'AskUserQuestion', questions: [] })
  expect(statuses.at(-1)).toBe('Waiting for your answer')
  await finish($, 'AskUserQuestion', { questions: [] }, 'answered')
  expect(statuses.at(-1)).toBe('Running Bash')
  await finish($, 'Bash', { command: 'ls' }, 'ok', undefined, bashId)
  expect(statuses.at(-1)).toBe('Working')
})

test('PermissionRequest alone shows Waiting for permission, repeating it is harmless, and the tool ending clears it', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PermissionRequest', async () => ({}))
  on('classic.PostToolUse', async () => ({}))
  stubBash(on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(BASH)
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  expect(statuses.at(-1)).toBe('Waiting for permission: Bash')
  const before = statuses.length
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  expect(statuses.at(-1)).toBe('Waiting for permission: Bash')
  expect(statuses.length).toBe(before + 1)
  await finish($, 'Bash', { command: 'ls' }, 'ok')
  expect(statuses.at(-1)).toBe('Working')
})

test('PermissionDenied clears the permission label when no PostToolUse follows', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PermissionRequest', async () => ({}))
  on('classic.PermissionDenied', async () => ({}))
  stubBash(on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(BASH)
  const bashId = lastId()
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  expect(statuses.at(-1)).toBe('Waiting for permission: Bash')
  await $.classic.PermissionDenied({ tool_name: 'Bash', tool_input: {}, tool_use_id: bashId, reason: 'no' })
  expect(statuses.at(-1)).toBe('Working')
})

test('PermissionDenied for one of two parallel calls keeps the other Running', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PermissionRequest', async () => ({}))
  on('classic.PermissionDenied', async () => ({}))
  stubBash(on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(BASH)
  await $.tool.call(BASH)
  const firstId = seenIds[0] ?? ''
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  expect(statuses.at(-1)).toBe('Waiting for permission: Bash')
  await $.classic.PermissionDenied({ tool_name: 'Bash', tool_input: {}, tool_use_id: firstId, reason: 'no' })
  expect(statuses.at(-1)).toBe('Running Bash')
})

test('PermissionDenied for a different call keeps the open permission label', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PermissionRequest', async () => ({}))
  on('classic.PermissionDenied', async () => ({}))
  stubBash(on)
  on('tool.call', { tool: 'Read' }, async () => ({ result: 'ok' }))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(BASH)
  await $.tool.call({ tool: 'Read', file_path: '/x' })
  const readId = lastId()
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  expect(statuses.at(-1)).toBe('Waiting for permission: Bash')
  await $.classic.PermissionDenied({ tool_name: 'Read', tool_input: {}, tool_use_id: readId, reason: 'rule' })
  expect(statuses.at(-1)).toBe('Waiting for permission: Bash')
})

test('AskUserQuestion shows Waiting for your answer until PostToolUse', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PostToolUse', async () => ({}))
  const gate = pending()
  on('tool.call', { tool: 'AskUserQuestion' }, async () => {
    await gate.wait

    return { result: 'answered' }
  })
  await $.turn.start({ text: 'go', turnId: 't1' })
  const call = $.tool.call({ tool: 'AskUserQuestion', questions: [] })
  await settle()
  expect(statuses.at(-1)).toBe('Waiting for your answer')
  gate.release()
  await call
  expect(statuses.at(-1)).toBe('Waiting for your answer')
  await finish($, 'AskUserQuestion', { questions: [] }, 'answered')
  expect(statuses.at(-1)).toBe('Working')
})

test('the plan tool never shows as Running and its answer passes through', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PostToolUse', async () => ({}))
  const out = await $.tool.call(SET)
  expect(out.result).toContain('Plan: Add README section')
  expect(statuses).toEqual(['Plan 0/3 · Outline'])
  // Its PostToolUse ends nothing and changes nothing.
  await finish($, TOOL, { op: 'set' }, out.result)
  expect(statuses).toEqual(['Plan 0/3 · Outline'])
})

test('a TaskCreate passes through the catch-all hook unchanged and ends Running at PostToolUse', async ($, on) => {
  const { statuses } = activitySetup(on)
  stubTasks(on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  const out = await $.tool.call(CREATE)
  expect(out.result).toEqual(CREATED)
  expect(statuses.at(-1)).toBe('Running TaskCreate')
  await finish($, 'TaskCreate', { subject: 'Write docs', activeForm: 'Writing docs' }, CREATED)
  expect(statuses.at(-1)).toBe('Plan 0/1 · Writing docs · Working')
})

test('a subagent tool call does not show as Running', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PostToolUse', async () => ({}))
  stubBash(on)
  const sub: Parameters<typeof $.tool.call>[0] & { agentId: string } = { ...BASH, agentId: 'sub-1' }
  await $.tool.call(sub)
  await finish($, 'Bash', { command: 'ls' }, 'ok', 'sub-1')
  expect(statuses).toEqual([])
})

test('a subagent tool call ending clears its permission label but not a main-loop Running phase', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PermissionRequest', async () => ({}))
  on('classic.PostToolUse', async () => ({}))
  const gate = pending()
  on('tool.call', { tool: 'Read' }, async () => {
    await gate.wait

    return { result: 'ok' }
  })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  expect(statuses.at(-1)).toBe('Waiting for permission: Bash')
  await finish($, 'Bash', { command: 'ls' }, 'ok', 'sub-1')
  expect(statuses.at(-1)).not.toContain('Waiting for permission')

  // A main-loop tool still running is not ended by a subagent call finishing.
  const main = $.tool.call({ tool: 'Read', file_path: '/x' })
  await settle()
  expect(statuses.at(-1)).toBe('Running Read')
  await finish($, 'Bash', { command: 'ls' }, 'ok', 'sub-1')
  expect(statuses.at(-1)).toBe('Running Read')
  gate.release()
  await main
})

test('PreCompact shows Compacting until PostCompact, and a subagent compaction shows nothing', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.PreCompact', async () => ({}))
  on('classic.PostCompact', async () => ({}))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.classic.PreCompact({ trigger: 'manual', custom_instructions: null, agent_id: 'sub-1' })
  expect(statuses.at(-1)).toBe('Working')
  await $.classic.PreCompact({ trigger: 'manual', custom_instructions: null })
  expect(statuses.at(-1)).toBe('Compacting')
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 's', agent_id: 'sub-1' })
  expect(statuses.at(-1)).toBe('Compacting')
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 's' })
  expect(statuses.at(-1)).toBe('Working')
})

test('subagent start and stop count running subagents, by id', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.SubagentStart', async () => ({}))
  on('classic.SubagentStop', async () => ({}))
  const start = (id: string) => $.classic.SubagentStart({ agent_id: id, agent_type: 'general-purpose' })
  const stop = (id: string) =>
    $.classic.SubagentStop({
      agent_id: id,
      agent_type: 'general-purpose',
      agent_transcript_path: '',
      stop_hook_active: false,
    })
  await start('a1')
  expect(statuses.at(-1)).toBe('Idle · 1 subagent')
  await start('a1')
  await start('a2')
  expect(statuses.at(-1)).toBe('Idle · 2 subagents')
  await stop('unrelated')
  expect(statuses.at(-1)).toBe('Idle · 2 subagents')
  await stop('a1')
  await stop('a2')
  expect(statuses.at(-1)).toBeUndefined()
})

test('turn.complete shows Interrupted and Error, and answer returns to idle', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('turn.complete', async (_$, e) => ({ text: e.answer }))
  const done = (reason: 'answer' | 'aborted' | 'error') =>
    $.turn.complete({ answer: '', durationMs: 1, isAborted: reason === 'aborted', turnId: 't1', reason })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await done('aborted')
  expect(statuses.at(-1)).toBe('Interrupted')
  await $.turn.start({ text: 'again', turnId: 't2' })
  await done('error')
  expect(statuses.at(-1)).toBe('Error')
  await $.turn.start({ text: 'again', turnId: 't3' })
  await done('answer')
  expect(statuses.at(-1)).toBeUndefined()
})

test('StopFailure shows Error with the detail', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('classic.StopFailure', async () => ({}))
  await $.classic.StopFailure({ error: 'rate_limit' })
  expect(statuses.at(-1)).toBe('Error: rate_limit')
})

test('a subagent turn.complete leaves the status unchanged', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('turn.complete', async (_$, e) => ({ text: e.answer }))
  await $.turn.start({ text: 'go', turnId: 't1' })
  const before = statuses.at(-1)
  await $.turn.complete({
    answer: '',
    durationMs: 1,
    isAborted: true,
    turnId: 't1',
    reason: 'aborted',
    agentId: 'sub-1',
  })
  expect(statuses.at(-1)).toBe(before)
  expect(before).toBe('Working')
})

test('session.end with reason clear resets the activity; other reasons do not', async ($, on) => {
  const { statuses } = activitySetup(on)
  on('session.end', async (_$, e) => ({ sessionId: e.sessionId }))
  await $.turn.start({ text: 'go', turnId: 't1' })
  const end = (reason: 'clear' | 'other') =>
    $.session.end({ reason, sessionId: 's1', resume: { id: 's1' } } as Parameters<typeof $.session.end>[0])
  await end('other')
  expect(statuses.at(-1)).toBe('Working')
  await end('clear')
  expect(statuses.at(-1)).toBeUndefined()
})

test('Notification is logged by type only, and the call result is unchanged', async ($, on) => {
  const { logs } = activitySetup(on)
  on('classic.Notification', async () => ({}))
  await $.classic.Notification({ message: 'secret text', notification_type: 'permission_prompt' })
  expect(logs).toEqual(['todo-list: notification permission_prompt'])
})

// The gate (T10). The gate allows unless the plan tool is registered and offered, and under
// `claude plugin test` registration does not run, so each test first sends a prompt.compose that
// lists the plan tool, which stores the name and marks it offered. Edit and Bash are stubbed
// beneath the mod, and toasts are recorded.
type Corrupt = { task: boolean; toast: boolean; plan?: boolean; hold?: number; land?: { armed: boolean; reads: number }; stalePlanReads?: number }
const gateSetup = async (
  $: Engine,
  on: On,
  corrupt: Corrupt = { task: false, toast: false },
): Promise<{ toasts: string[]; logs: string[]; statuses: Array<string | undefined> }> => {
  const toasts: string[] = []
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('prompt.compose', async () => ({ sections: [] }))
  on('ui.toast', async (_$, e, next) => {
    if (corrupt.toast) throw new Error('toast failed')
    toasts.push(e.text)

    return next(e)
  })
  // The seam for a forced throw: once `corrupt.task` is set, the task atom reads back malformed.
  on('state.get', async (_$, e, next) => {
    // One-shot: update() re-reads a malformed value several times before it throws, so a seam that
    // cleared on the first read would let the retry succeed. It stays malformed until the plan guard
    // has logged its failure, and clears itself at the next read.
    if (corrupt.plan && logs.some(line => line.startsWith('todo-list: plan tool threw'))) corrupt.plan = false
    if (e.key === 'dropShown' && corrupt.hold !== undefined && corrupt.hold > 0) {
      corrupt.hold -= 1
      for (let tick = 0; tick < 200; tick++) await Promise.resolve()
    }
    if (corrupt.plan && e.key === 'plan') return { value: { value: null, version: 1 } }
    // The next reads of the plan atom answer with the plan as it was before its approval draft landed.
    if (corrupt.stalePlanReads !== undefined && corrupt.stalePlanReads > 0 && e.key === 'plan') {
      corrupt.stalePlanReads -= 1
      const res = await next(e)

      const stored = res.value?.value
      if (res.value === undefined || typeof stored !== 'object' || stored === null) return res

      return { value: { ...res.value, value: { ...stored, approval: undefined } } }
    }
    // The second read of the task atom while armed is the update's own: the plan has landed since the snapshot.
    if (corrupt.land?.armed && e.key === 'task') {
      corrupt.land.reads += 1
      if (corrupt.land.reads === 2) {
        corrupt.land.armed = false
        const res = await next(e)

        return res.value === undefined ? res : { value: { ...res.value, value: { open: true, planned: true, denies: 0 } } }
      }
    }

    return corrupt.task && e.key === 'task' ? { value: { value: null, version: 1 } } : next(e)
  })
  on('tool.call', { tool: 'Edit' }, async () => ({ result: 'edited' }))
  on('tool.call', { tool: 'Read' }, async () => ({ result: 'read' }))
  const { logs, statuses } = setup(on)
  const base = { model: 'm', promptModel: 'm', surfaces: [], outputStyle: null, traits: [] }
  await $.prompt.compose({ ...base, tools: ['Read', 'Edit', TOOL] })

  return { toasts, logs, statuses }
}
const EDIT = { tool: 'Edit', file_path: '/x', old_string: 'a', new_string: 'b' } as const
const isDenied = (out: { deny?: string }): boolean => out.deny !== undefined

test('gate: Edit is denied before a plan and allowed after a set', { options: { approval: false } }, async ($, on) => {
  const { toasts } = await gateSetup($, on)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  const denied = await $.tool.call(EDIT)
  expect(denied.deny).toContain(TOOL)
  expect(denied.deny).toContain('"op":"set"')
  // The hook returns a fixed text: gate.ts's denyText with the tool name taken out.
  expect(denied.deny).toBe(denyText('X', TOOL).replace('Blocked X:', 'Blocked:').replace('retry X.', 'retry the tool.'))
  expect(toasts).toEqual(['Blocked Edit: no plan yet. /todo off turns this off.'])
  await $.tool.call(SET)
  const allowed = await $.tool.call(EDIT)
  expect(allowed.deny).toBeUndefined()
  expect(allowed.result).toBe('edited')
})

test('gate: Read is allowed with no plan', async ($, on) => {
  const { toasts } = await gateSetup($, on)
  await $.turn.start({ text: 'look', turnId: 't1' })
  const out = await $.tool.call({ tool: 'Read', file_path: '/x' })
  expect(out.result).toBe('read')
  expect(toasts).toEqual([])
})

test('gate: enforce false in the plugin options allows Edit', { options: { enforce: false } }, async ($, on) => {
  const { toasts } = await gateSetup($, on)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  const out = await $.tool.call(EDIT)
  expect(out.result).toBe('edited')
  expect(toasts).toEqual([])
})

test('gate: /todo off allows Edit and /todo on re-arms the gate', async ($, on) => {
  await gateSetup($, on)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  const off = await $.command.run(todo('off'))
  expect(off.text).toContain('off')
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  const onReply = await $.command.run(todo('on'))
  expect(onReply.text).toContain('on')
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
})

test('gate: emptying a plan that waits for approval does not let Edit through', async ($, on) => {
  await gateSetup($, on)
  // The settings file makes every plan wait, so a one-step plan is a draft.
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  disk['/cfg/todo-list/settings.json'] = '{"v":2,"approvalRule":{"minSteps":0,"nested":false,"parallel":false,"userSteps":false}}'
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  await $.tool.call({ tool: TOOL, op: 'set', title: 'T', nodes: [{ title: 'A' }] })
  expect(String((await $.tool.call(EDIT)).deny)).toContain('waiting for the user')
  const emptied = await $.tool.call({ tool: TOOL, op: 'remove', id: '1' })
  // The empty draft names the ways out instead of asking for approval of nothing.
  expect(String(emptied.result)).toContain('op "set"')
  const out = await $.tool.call(EDIT)
  expect(out.result).toBeUndefined()
  expect(String(out.deny)).toContain('plan is empty')
  expect(String(out.deny)).toContain('/todo clear')
})

test('gate: Edit on a symlink that resolves into the builder folder is denied', { options: { approval: false } }, async ($, on) => {
  // Every hook is registered before the first call through `$`.
  on('fs.stat', async (_$, e) => {
    if (e.path === '/work/link.json') return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: true, realPath: '/cfg/todo-list/viewer.json' } }
    throw new Error('ENOENT')
  })
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: { command: 'todo' } }))
  on('ui.panes', async () => ({ value: [] }))
  on('ui.open', async () => ({ value: { isPlaced: true as const } }))
  await gateSetup($, on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  await $.session.start({ cwd: '/work/app', isInteractive: true, surface: 'terminal' })
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  await $.tool.call(SET)
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  const out = await $.tool.call({ ...EDIT, file_path: '/work/link.json' })
  expect(String(out.deny)).toContain("workflow builder's files")
  // A file that does not exist yet resolves through its nearest existing parent.
  const viaDir = await $.tool.call({ ...EDIT, file_path: '/work/link.json/sub.json' })
  expect(String(viaDir.deny)).toContain("workflow builder's files")
})

test('gate: ".." after a symbolic link is applied to where the link lands, not to its spelling', { options: { approval: false } }, async ($, on) => {
  // /work/sess links to /cfg/todo-list/sessions, so /work/sess/../viewer.json is /cfg/todo-list/viewer.json
  // on disk, while the spelling reads /work/viewer.json.
  on('fs.stat', async (_$, e) => {
    if (e.path === '/') return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/' } }
    if (e.path === '/work') return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' } }
    if (e.path === '/work/sess') return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: true, realPath: '/cfg/todo-list/sessions' } }
    if (e.path === '/cfg/todo-list') return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/cfg/todo-list' } }
    throw new Error('ENOENT')
  })
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: { command: 'todo' } }))
  on('ui.panes', async () => ({ value: [] }))
  on('ui.open', async () => ({ value: { isPlaced: true as const } }))
  await gateSetup($, on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  await $.session.start({ cwd: '/work/app', isInteractive: true, surface: 'terminal' })
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  await $.tool.call(SET)
  const out = await $.tool.call({ ...EDIT, file_path: '/work/sess/../viewer.json' })
  expect(String(out.deny)).toContain("workflow builder's files")
  // A ".." can climb out of a folder not made yet and back into the link.
  expect(String((await $.tool.call({ ...EDIT, file_path: '/work/newdir/../sess/../viewer.json' })).deny)).toContain("workflow builder's files")
  expect((await $.tool.call({ ...EDIT, file_path: '/work/app/../notes.md' })).result).toBe('edited')
})

test('gate: a throw in the gate path allows the call', async ($, on) => {
  const corrupt = { task: false, toast: false }
  await gateSetup($, on, corrupt)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
  // The gate now reads a malformed task atom and throws; the guard fails open.
  corrupt.task = true
  const out = await $.tool.call(EDIT)
  expect(out.deny).toBeUndefined()
  expect(out.result).toBe('edited')
})

test('gate: a plan tool failure answers with the error text and leaves no plan', async ($, on) => {
  const corrupt: Corrupt = { task: false, toast: false }
  await gateSetup($, on, corrupt)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  // The plan atom reads back malformed, so the plan update throws and the guard answers.
  corrupt.plan = true
  expect((await $.tool.call(SET)).result).toBe('Error: the plan tool failed. Try again.')
  expect(String((await $.tool.call(SHOW)).result)).toContain('No plan yet')
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
})

test('gate: a subagent Edit is allowed', async ($, on) => {
  const { toasts } = await gateSetup($, on)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  const sub: Parameters<typeof $.tool.call>[0] & { agentId: string } = { ...EDIT, agentId: 'sub-1' }
  const out = await $.tool.call(sub)
  expect(out.result).toBe('edited')
  expect(toasts).toEqual([])
})

test('gate: the 4th blocked call in a turn is allowed, and the toast shows once per turn', async ($, on) => {
  const { toasts } = await gateSetup($, on)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
  // Three denies, one deny toast.
  expect(toasts).toEqual(['Blocked Edit: no plan yet. /todo off turns this off.'])
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  // The pause toast also shows once.
  expect(toasts).toEqual(['Blocked Edit: no plan yet. /todo off turns this off.', 'Plan enforcement paused for this turn'])
  // A new prompt re-arms the gate and the deny toast shows again.
  await $.turn.start({ text: 'another edit', turnId: 't2' })
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
  expect(toasts).toHaveLength(3)
})

test('gate: four concurrent blocked calls give exactly three denies, one deny toast and one pause toast', async ($, on) => {
  const { toasts } = await gateSetup($, on)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  const outs = await Promise.all([$.tool.call(EDIT), $.tool.call(EDIT), $.tool.call(EDIT), $.tool.call(EDIT)])
  expect(outs.filter(isDenied)).toHaveLength(3)
  expect(outs.filter(out => out.result === 'edited')).toHaveLength(1)
  expect(toasts.filter(text => text.startsWith('Blocked Edit'))).toHaveLength(1)
  expect(toasts.filter(text => text === 'Plan enforcement paused for this turn')).toHaveLength(1)
})

test('gate: a throwing toast does not change the deny', async ($, on) => {
  const corrupt = { task: false, toast: true }
  await gateSetup($, on, corrupt)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  const denied = await $.tool.call(EDIT)
  expect(denied.deny).toContain(TOOL)
  expect(denied.result).toBeUndefined()
})

test('gate: a plan landing between the snapshot and the update allows the call, with no deny and no toast', async ($, on) => {
  const corrupt: Corrupt = { task: false, toast: false, land: { armed: false, reads: 0 } }
  const { toasts } = await gateSetup($, on, corrupt)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  // The gate reads the task atom twice: the snapshot, then the update's own read. The plan lands in between.
  if (corrupt.land !== undefined) corrupt.land.armed = true
  const raced = await $.tool.call(EDIT)
  expect(raced.deny).toBeUndefined()
  expect(raced.result).toBe('edited')
  expect(toasts).toEqual([])
  // The raced call counted no deny, and the plan stays in force for the next call.
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  expect(toasts).toEqual([])
})

test('gate: a draft that lands after the gate first read the plan still holds the call', async ($, on) => {
  const corrupt: Corrupt = { task: false, toast: false }
  await gateSetup($, on, corrupt)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  await $.tool.call(SET)
  // The gate's first read of the plan sees it before the draft; the read after the decision sees the draft.
  corrupt.stalePlanReads = 1
  const out = await $.tool.call(EDIT)
  expect(out.result).toBeUndefined()
  expect(String(out.deny)).toContain('waiting for the user')
})

// A mirror whose first compare-and-set misses (T02). `update` retries a write that missed its
// ifVersion, running the reducer again on the plan that beat it. The seam hooks the first write to
// the plan atom after it is armed: it writes `swap(previous)` in its place and answers isSet false,
// as if another PostToolUse had written first. The start plan holds `count` skipped leaves, so
// the plan is finished and a new turn starts unplanned.
const missSetup = async ($: Engine, on: On, count: number, swapTo: number): Promise<{ statuses: Array<string | undefined>; logs: string[]; toasts: string[] }> => {
  const armed = { value: false }
  stubTasks(on)
  on('state.set', async (_$, e, next) => {
    if (e.key !== 'plan' || !armed.value) return next(e)
    armed.value = false
    const prev = e.previous
    if (prev === undefined) return next(e)
    // Fewer nodes: a prefix of the stored plan. More: the stored plan plus copies of its first node.
    const nodes = prev.nodes.slice(0, swapTo)
    while (nodes.length < swapTo) nodes.push({ ...prev.nodes[0]!, id: `x${nodes.length}`, title: `filler ${nodes.length}` })
    const { ifVersion: _dropped, ...unconditional } = e
    const written = await next({ ...unconditional, value: { ...prev, nodes } })
    if (written.value === undefined) return written

    return { value: { isSet: false, version: written.value.version } }
  })
  // gateSetup sends the first event through `$`, so every hook above is registered before it.
  const world = await gateSetup($, on)
  const titles = Array.from({ length: count }, (_, i) => ({ title: `Step ${i + 1}` }))
  await $.tool.call({ tool: TOOL, op: 'set', title: 'Big plan', nodes: titles })
  const done = titles.map((_, i) => ({ id: String(i + 1), status: 'skipped' }))
  await $.tool.call({ tool: TOOL, op: 'update', updates: done })
  await $.turn.start({ text: 'edit a file', turnId: 't2' })
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
  world.logs.length = 0
  world.statuses.length = 0
  armed.value = true

  return world
}

test('mirror: a TaskCreate that errors on the first attempt and fits on the retry is mirrored', { options: { approval: false } }, async ($, on) => {
  const { statuses, logs } = await missSetup($, on, 60, 30)
  await $.tool.call(CREATE)
  await finish($, 'TaskCreate', { subject: 'Write docs', activeForm: 'Writing docs' }, CREATED)
  expect(String((await $.tool.call(SHOW)).result)).toContain('Write docs')
  expect(statuses.at(-1)).toContain('Writing docs')
  expect(logs.filter(line => line.includes('not mirrored'))).toEqual([])
  const out = await $.tool.call(EDIT)
  expect(out.deny).toBeUndefined()
  expect(out.result).toBe('edited')
})

test('mirror: a TaskCreate that fits on the first attempt and errors on the retry stays unplanned', async ($, on) => {
  const { logs } = await missSetup($, on, 59, 60)
  await $.tool.call(CREATE)
  await finish($, 'TaskCreate', { subject: 'Write docs', activeForm: 'Writing docs' }, CREATED)
  expect(String((await $.tool.call(SHOW)).result)).not.toContain('Write docs')
  expect(logs.filter(line => line.includes('not mirrored'))).toHaveLength(1)
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
})

test('mirror: a TaskUpdate for an unknown id is ignored, so the gate stays closed and no toast fires', async ($, on) => {
  stubTasks(on)
  const { toasts, logs } = await gateSetup($, on)
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  await finish($, 'TaskUpdate', { taskId: '99', status: 'completed' }, DONE)
  expect(logs.filter(line => line.includes('TaskUpdate ignored'))).toHaveLength(1)
  expect(logs.filter(line => line.includes('not mirrored'))).toEqual([])
  expect(isDenied(await $.tool.call(EDIT))).toBe(true)
  expect(toasts).toEqual(['Blocked Edit: no plan yet. /todo off turns this off.'])
})

// The dropped-mirror toast (T06): one toast per session, a fixed reason, never the task text.
const dropToast = (reason: string): string => `Plan not updated: ${reason}`
const nodeTitles = Array.from({ length: 60 }, (_, i) => ({ title: `Step ${i + 1}` }))
const fullPlan = async ($: Engine): Promise<string> => {
  await $.tool.call({ tool: TOOL, op: 'set', title: 'Big plan', nodes: nodeTitles })

  return String((await $.tool.call(SHOW)).result)
}
const clearSession = (
  $: Engine,
  reason: 'clear' | 'other',
): ReturnType<Engine['session']['end']> =>
  $.session.end({ reason, sessionId: 's1', resume: { id: 's1' } } as Parameters<typeof $.session.end>[0])

test('drop toast: a 60-node plan plus TaskCreate shows one toast and leaves the plan unchanged', { options: { approval: false } }, async ($, on) => {
  stubTasks(on)
  const { toasts } = await gateSetup($, on)
  const before = await fullPlan($)
  await finish($, 'TaskCreate', { subject: 'Write docs' }, CREATED)
  expect(toasts).toEqual([dropToast(DROPPED_NOT_MIRRORED)])
  expect(String((await $.tool.call(SHOW)).result)).toBe(before)
})

test('drop toast: the toast text carries no subject or title from the input', { options: { approval: false } }, async ($, on) => {
  stubTasks(on)
  const { toasts } = await gateSetup($, on)
  await fullPlan($)
  await finish($, 'TaskCreate', { subject: 'Quarterly-secret-subject' }, { task: { id: '8', subject: 'Quarterly-secret-subject' } })
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).not.toContain('Quarterly-secret-subject')
  expect(toasts[0]).not.toContain('Step 1')
  expect(toasts[0]).not.toMatch(/\d/)
})

test('drop toast: two concurrent failures show one toast, even when both read the flag as false', { options: { approval: false } }, async ($, on) => {
  stubTasks(on)
  // `hold` makes the first two reads of the flag wait, so both callers see false before either
  // writes. Only a compare-and-set claim then lets exactly one of them toast; a read-then-write
  // would toast twice.
  const corrupt: Corrupt = { task: false, toast: false, hold: 2 }
  const { toasts } = await gateSetup($, on, corrupt)
  await fullPlan($)
  await Promise.all([
    finish($, 'TaskCreate', { subject: 'A' }, { task: { id: '8', subject: 'A' } }),
    finish($, 'TaskCreate', { subject: 'B' }, { task: { id: '9', subject: 'B' } }),
  ])
  expect(toasts).toEqual([dropToast(DROPPED_NOT_MIRRORED)])
})

test('drop toast: a failure that fits on the retry shows no toast', async ($, on) => {
  const { toasts, logs } = await missSetup($, on, 60, 30)
  await finish($, 'TaskCreate', { subject: 'Write docs', activeForm: 'Writing docs' }, CREATED)
  expect(String((await $.tool.call(SHOW)).result)).toContain('Write docs')
  expect(logs.filter(line => line.includes('not mirrored'))).toEqual([])
  expect(toasts.filter(text => text.startsWith('Plan not updated'))).toEqual([])
})

test('drop toast: an unrecognised TaskCreate response shows one toast', async ($, on) => {
  stubTasks(on)
  const { toasts, logs } = await gateSetup($, on)
  await finish($, 'TaskCreate', { subject: 'Write docs' }, { unexpected: true })
  await finish($, 'TaskCreate', { subject: 'Write docs' }, { unexpected: true })
  expect(logs.filter(line => line.includes('response not recognised'))).toHaveLength(2)
  expect(toasts).toEqual([dropToast(DROPPED_UNRECOGNISED)])
})

test('drop toast: a TaskUpdate the tool reported as failed shows no toast and keeps the slot', async ($, on) => {
  stubTasks(on)
  const { toasts, logs } = await gateSetup($, on)
  await finish($, 'TaskUpdate', { taskId: '5', status: 'completed' }, { success: false, taskId: '5' })
  expect(logs.filter(line => line.includes('reported failure'))).toHaveLength(1)
  expect(toasts.filter(text => text.startsWith('Plan not updated'))).toEqual([])
  await finish($, 'TaskCreate', { subject: 'Write docs' }, { unexpected: true })
  expect(toasts).toEqual([dropToast(DROPPED_UNRECOGNISED)])
})

test('drop toast: a session clear re-arms it, any other session end does not', { options: { approval: false } }, async ($, on) => {
  stubTasks(on)
  on('session.end', async (_$, e) => ({ sessionId: e.sessionId }))
  const { toasts } = await gateSetup($, on)
  await fullPlan($)
  const fail = (): ReturnType<typeof finish> => finish($, 'TaskCreate', { subject: 'Write docs' }, CREATED)
  await fail()
  expect(toasts).toHaveLength(1)
  await clearSession($, 'other')
  await fail()
  expect(toasts).toHaveLength(1)
  await clearSession($, 'clear')
  // The host resets the plan on /clear too; the test engine does not, so the plan is still full.
  await fail()
  expect(toasts).toEqual([dropToast(DROPPED_NOT_MIRRORED), dropToast(DROPPED_NOT_MIRRORED)])
})

// Draws the pane and returns the element tree as JSON, so a test can look for a colour.
const drawPane = async ($: Engine, bodyColumns = 60, bodyRows = 20): Promise<string> => {
  const element = await $.ui.render({
    surface: 'terminal',
    component: 'Pane',
    requestId: 'todo',
    viewport: { columns: 120, rows: 40 },
    props: {
      title: 'Plan',
      isFocused: false,
      bodyColumns,
      placement: 'inline',
      scroll: { offset: 0, bodyRows },
      view: {},
    },
  })

  return JSON.stringify(element)
}
const STARTED = { tool: TOOL, op: 'update', updates: [{ id: '1.1', status: 'in_progress' }] }

test('an accentColor option or a saved accent from an older version loads without error and the pane keeps the default', { options: { accentColor: 'green' } }, async ($, on) => {
  setup(on)
  fakeStore(on, { accentColor: 'magenta' })
  await $.tool.call(SET)
  await $.tool.call(STARTED)
  const out = await drawPane($)
  expect(out).toContain(DEFAULT_COLOR)
  expect(out).not.toContain('"color":"green"')
  expect(out).not.toContain('"color":"magenta"')
})

test('a pane with few body rows keeps the current step in view and counts what it hides', async ($, on) => {
  setup(on)
  const leaves = (from: number, to: number): Array<{ title: string }> =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ title: `Leaf ${from + i}` }))
  await $.tool.call({
    tool: TOOL,
    op: 'set',
    title: 'Big plan',
    nodes: [
      { title: 'First', children: leaves(1, 8) },
      { title: 'Second', children: leaves(9, 17) },
    ],
  })
  await $.tool.call({ tool: TOOL, op: 'update', updates: [{ id: '2.9', status: 'in_progress' }] })
  const out = await drawPane($, 60, 6)
  expect(out).toContain('Leaf 17')
  expect(out).toMatch(/\+\d+ more/)
})

// A render that sees a new terminal size re-opens the listed pane once; the re-open is not awaited
// by the render, so the tests let it settle.
const drawAt = async ($: Engine, columns: number, rows: number): Promise<void> => {
  await $.ui.render({
    surface: 'terminal',
    component: 'Pane',
    requestId: 'todo',
    viewport: { columns, rows },
    props: { title: 'Plan', isFocused: false, bodyColumns: 60, placement: 'inline', scroll: { offset: 0, bodyRows: 10 }, view: {} },
  })
  for (let i = 0; i < 2000; i++) await Promise.resolve()
}
const recordPane = (on: On, listed: boolean): string[] => {
  const calls: string[] = []
  on('ui.panes', async () => ({
    value: listed ? [{ id: 'todo', title: 'Plan', isShown: true, isFocused: false, isPlaced: true }] : [],
  }))
  on('ui.close', async (_$, e) => {
    calls.push(`close ${e.id}`)

    return { value: undefined }
  })
  on('ui.open', async (_$, e) => {
    calls.push(`open ${e.id} ${e.rows}`)

    return { value: { isPlaced: true as const } }
  })

  return calls
}

test('a render at a new viewport size closes and re-opens the pane once with the plan rows', async ($, on) => {
  setup(on)
  const calls = recordPane(on, true)
  await $.tool.call(SET)
  await drawAt($, 120, 20)
  expect(calls).toEqual(['close todo', 'open todo 8'])
  await drawAt($, 120, 45)
  expect(calls).toEqual(['close todo', 'open todo 8', 'close todo', 'open todo 8'])
})

test('a render at the same viewport size twice re-opens nothing the second time', async ($, on) => {
  setup(on)
  const calls = recordPane(on, true)
  await drawAt($, 120, 20)
  const first = calls.length
  await drawAt($, 120, 20)
  expect(first).toBe(2)
  expect(calls).toHaveLength(first)
})

test('a pane the person closed is never re-opened by a render', async ($, on) => {
  setup(on)
  const calls = recordPane(on, false)
  await drawAt($, 120, 20)
  await drawAt($, 46, 45)
  expect(calls).toEqual([])
})

test('a viewport change to 80 columns closes nothing and keeps the pane open', async ($, on) => {
  setup(on)
  const calls = recordPane(on, true)
  await drawAt($, 80, 20)
  await drawAt($, 46, 45)
  expect(calls).toEqual([])
})

// An in-memory $.store that records writes; mock.store cannot be combined with a spy hook.
const fakeStore = (on: On, entries: Record<string, string> = {}): string[] => {
  const writes: string[] = []
  on('store.get', async (_$, e) => ({ value: entries[e.key] }))
  on('store.set', async (_$, e) => {
    entries[e.key] = String(e.value)
    writes.push(`set ${e.key}=${String(e.value)}`)

    return { value: undefined }
  })
  on('store.delete', async (_$, e) => {
    delete entries[e.key]
    writes.push(`delete ${e.key}`)

    return { value: undefined }
  })

  return writes
}
const startSession = async ($: Engine, on: On): Promise<void> => {
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/tmp', isInteractive: false, surface: 'terminal' })
}

// The web viewer: the snapshot writer, the pane opt-in and /todo web.
const startInteractive = async ($: Engine, on: On): Promise<string[]> => {
  const opened: string[] = []
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('session.end', async (_$, e) => ({ sessionId: e.sessionId }))
  on('command.register', async () => ({ value: { command: 'todo' } }))
  on('ui.panes', async () => ({ value: [] }))
  on('ui.open', async (_$, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true as const } }
  })
  await $.session.start({ cwd: '/work/app', isInteractive: true, surface: 'terminal' })

  return opened
}

test('the pane does not open at session.start by default', async ($, on) => {
  setup(on)
  expect(await startInteractive($, on)).toEqual([])
})

test('the pane opens at session.start when autoOpenPane is on', { options: { autoOpenPane: true } }, async ($, on) => {
  setup(on)
  expect(await startInteractive($, on)).toEqual(['todo'])
})

test('/todo with an unknown argument lists the web subcommand', async ($, on) => {
  setup(on)
  expect((await $.command.run(todo('nope'))).text).toContain('/todo web')
})

test('a plan change writes the session snapshot once, and session.end writes the ended record', { options: { approval: false } }, async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  await startInteractive($, on)
  const path = '/cfg/todo-list/sessions/sess-1.json'
  expect(files.map(f => f.path)).toEqual([path])
  await $.tool.call(SET)
  await settleLong()
  const live = JSON.parse(files.at(-1)?.text ?? '{}') as { ended: boolean; project: string; plan: { title: string; nodes: unknown[] } }
  expect(live).toMatchObject({ ended: false, project: 'app', plan: { title: 'Add README section' } })
  expect(live.plan.nodes).toHaveLength(4)
  const writes = files.length
  await $.tool.call(SHOW)
  await settleLong()
  expect(files).toHaveLength(writes)
  await $.session.end({ reason: 'other', sessionId: 'sess-1', resume: { id: 'sess-1' } } as Parameters<typeof $.session.end>[0])
  expect(JSON.parse(files.at(-1)?.text ?? '{}')).toMatchObject({ ended: true, plan: { title: 'Add README section' } })
})

test('a session title from UserPromptSubmit or SessionStart lands in the written snapshot, and the events pass through', { options: { approval: false } }, async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  on('classic.SessionStart', async () => ({}))
  on('classic.UserPromptSubmit', async () => ({}))
  await startInteractive($, on)
  const lastName = (): string => (JSON.parse(files.at(-1)?.text ?? '{}') as { name?: string }).name ?? 'missing'
  expect(lastName()).toBe('')
  const writes = files.length
  await $.classic.UserPromptSubmit({ prompt: 'hi', session_title: '  Fix the\nlogin bug ' })
  await settleLong()
  expect(lastName()).toBe('Fix the login bug')
  expect(files.length).toBe(writes + 1)
  // The same title again writes nothing; an empty or missing one keeps the name.
  await $.classic.UserPromptSubmit({ prompt: 'hi', session_title: 'Fix the login bug' })
  await $.classic.UserPromptSubmit({ prompt: 'hi', session_title: '' })
  await $.classic.UserPromptSubmit({ prompt: 'hi' })
  await settleLong()
  expect(files.length).toBe(writes + 1)
  await $.classic.SessionStart({ source: 'resume', session_title: 'Renamed' })
  await settleLong()
  expect(lastName()).toBe('Renamed')
  await $.session.end({ reason: 'other', sessionId: 'sess-1', resume: { id: 'sess-1' } } as Parameters<typeof $.session.end>[0])
  expect(JSON.parse(files.at(-1)?.text ?? '{}')).toMatchObject({ ended: true, name: 'Renamed' })
})

test('webViewer false writes no snapshot', { options: { webViewer: false } }, async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  await startInteractive($, on)
  await $.tool.call(SET)
  await settleLong()
  expect(files).toEqual([])
})

test('/todo web starts the viewer, opens the browser and answers the address', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runResult = ran(0, `{"url":"${TOKEN_URL}"}\n`)
  const out = await $.command.run(todo('web'))
  expect(out.text).toBe(`Plan viewer: ${TOKEN_URL}`)
  const started = commands.find(c => c[0] === 'node')
  expect(started?.slice(2)).toEqual(['--ensure', '--dir', '/cfg/todo-list/sessions'])
  expect(commands.some(c => c[0] === 'open' && c[1] === TOKEN_URL)).toBe(true)
})

test('/todo web reports why the viewer did not start', async ($, on) => {
  setup(on)
  env = { HOME: '/home/me' }
  runResult = ran(1, '', 'port busy\n')
  expect((await $.command.run(todo('web'))).text).toBe('The viewer did not start: port busy')
  expect(commands.some(c => c[0] === 'bun')).toBe(false)
})

test('/todo web falls through to bun only when node cannot start', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runFails = { node: 'spawn node ENOENT' }
  runResult = ran(0, `{"url":"${TOKEN_URL}"}\n`)
  expect((await $.command.run(todo('web'))).text).toBe(`Plan viewer: ${TOKEN_URL}`)
  expect(commands.some(c => c[0] === 'bun')).toBe(true)
})

test('/todo web says Node.js is missing only when both runtimes are missing', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runFails = { node: 'spawn node ENOENT', bun: 'spawn bun ENOENT' }
  expect((await $.command.run(todo('web'))).text).toBe('Node.js was not found on PATH; install Node 18+ to use /todo web.')
})

// Mounts the pane on the terminal, so a test can find the footer's elements and press them.
const mountPane = ($: Engine, bodyRows = 20, view: { agentId?: string } = {}, isFocused = false) =>
  $.ui.mount({
    plugin: 'todo-list',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'todo',
    viewport: { columns: 100, rows: 40 },
    props: { title: 'Plan', isFocused, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows }, view },
  })

// Records what the footer's presses copy and toast.
const recordPress = (on: On): { copied: string[]; toasts: string[]; copyResult: UiCopyResult } => {
  const out: { copied: string[]; toasts: string[]; copyResult: UiCopyResult } = {
    copied: [],
    toasts: [],
    copyResult: { isCopied: true },
  }
  on('ui.copy', async (_$, e) => {
    out.copied.push(e.text)

    return { value: out.copyResult }
  })
  on('ui.toast', async (_$, e) => {
    out.toasts.push(e.text)

    return { value: undefined }
  })

  return out
}

test('the pane footer takes one row from the tree and keeps the current step visible', async ($, on) => {
  setup(on)
  const leaves = Array.from({ length: 17 }, (_, i) => ({ title: `Leaf ${i + 1}` }))
  await $.tool.call({ tool: TOOL, op: 'set', title: 'Big plan', nodes: [{ title: 'First', children: leaves }] })
  await $.tool.call({ tool: TOOL, op: 'update', updates: [{ id: '1.17', status: 'in_progress' }] })
  const ui = await mountPane($, 6)
  expect(await ui.find({ key: 'viewer-open' })).toBeDefined()
  expect(await ui.find({ key: 'viewer-copy' })).toBeUndefined()
  expect(await ui.find({ text: 'Leaf 17' })).toBeDefined()
  const rows = (await ui.findAll({ type: 'Text' })).filter(t => t.props.wrap === 'truncate-end')
  expect(rows).toHaveLength(5)
})

test('Open in the pane footer starts the viewer and opens the browser, then Copy copies a fresh login link', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runResult = ran(0, `{"url":"${TOKEN_URL}"}\n`)
  const rec = recordPress(on)
  const ui = await mountPane($)
  await ui.press({ key: 'viewer-open' })
  expect(commands.some(c => c[0] === 'node' && c.includes('--ensure'))).toBe(true)
  expect(commands.some(c => c[0] === 'open' && c[1] === TOKEN_URL)).toBe(true)
  expect(rec.toasts).toEqual([])
  // The port is known now, so the footer shows the address and Copy, and never the login code.
  expect(await ui.find({ type: 'Text', text: /127\.0\.0\.1:47390/ })).toBeDefined()
  expect(await ui.find({ type: 'Link' })).toBeUndefined()
  expect(JSON.stringify(await ui.drawn())).not.toContain('?c=')
  await ui.press({ key: 'viewer-copy' })
  expect(rec.copied).toEqual([TOKEN_URL])
  expect(rec.toasts).toEqual(['Login link copied; it works once, within 2 minutes.'])
})

test('Open in the pane footer says so when the browser did not open, without the login link', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runResult = ran(0, `{"url":"${TOKEN_URL}"}\n`)
  runFails = { open: 'spawn open ENOENT' }
  const rec = recordPress(on)
  const ui = await mountPane($)
  await ui.press({ key: 'viewer-open' })
  expect(rec.toasts).toEqual(['The viewer is running, but the browser did not open. Run /todo web for the login link.'])
})

test('the pane footer address follows the port of the latest start and clears when a start fails', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runResult = ran(0, `{"url":"${TOKEN_URL}"}\n`)
  recordPress(on)
  const ui = await mountPane($)
  await ui.press({ key: 'viewer-open' })
  expect(await ui.find({ type: 'Text', text: /127\.0\.0\.1:47390/ })).toBeDefined()
  // Another session restarted the viewer on another port: the next start answers with it.
  runResult = ran(0, `{"url":"${TOKEN_URL.replace('47390', '47391')}"}\n`)
  await ui.press({ key: 'viewer-open' })
  expect(await ui.find({ type: 'Text', text: /127\.0\.0\.1:47391/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /127\.0\.0\.1:47390/ })).toBeUndefined()
  runFails = { node: 'spawn node ENOENT', bun: 'spawn bun ENOENT' }
  await ui.press({ key: 'viewer-open' })
  expect(await ui.find({ type: 'Text', text: /127\.0\.0\.1:/ })).toBeUndefined()
  expect(await ui.find({ key: 'viewer-copy' })).toBeUndefined()
})

test('Open in the pane footer toasts why the viewer did not start', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runFails = { node: 'spawn node ENOENT', bun: 'spawn bun ENOENT' }
  const rec = recordPress(on)
  const ui = await mountPane($)
  await ui.press({ key: 'viewer-open' })
  expect(rec.toasts).toEqual(['Node.js was not found on PATH; install Node 18+ to use /todo web.'])
})

test('Copy in the pane footer toasts the reason a copy did not take', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runResult = ran(0, `{"url":"${TOKEN_URL}"}\n`)
  const rec = recordPress(on)
  rec.copyResult = { isCopied: false, reason: 'no-clipboard' }
  const ui = await mountPane($)
  await ui.press({ key: 'viewer-open' })
  await ui.press({ key: 'viewer-copy' })
  expect(rec.toasts).toEqual(['Could not copy the login link: this terminal has no clipboard tool.'])
})

test('the pane footer is not drawn in a subagent view or a body under 3 rows', async ($, on) => {
  setup(on)
  await $.tool.call(SET)
  const cases: Array<[number, { agentId?: string }, boolean]> = [
    [20, { agentId: 'agent-1' }, false],
    [2, {}, false],
    [3, {}, true],
  ]
  for (const [bodyRows, view, drawn] of cases) {
    const ui = await mountPane($, bodyRows, view)
    expect((await ui.find({ key: 'viewer-open' })) !== undefined).toBe(drawn)
    await ui.unmount()
  }
})

test('the pane footer is not drawn when webViewer is off', { options: { webViewer: false } }, async ($, on) => {
  setup(on)
  await $.tool.call(SET)
  const ui = await mountPane($)
  expect(await ui.find({ key: 'viewer-open' })).toBeUndefined()
})

test('the pane footer starts with Approve while a plan waits, and drops it once approved', async ($, on) => {
  const rec = recordPress(on)
  setup(on)
  await startInteractive($, on)
  await $.tool.call(SET)
  // Unfocused, Enter on an empty prompt approves: the item names Enter and carries no hotkey.
  const idle = await mountPane($, 20, {}, false)
  const approve = await idle.find({ key: 'viewer-approve' })
  expect(approve?.props.hotkey).toBeUndefined()
  expect(JSON.stringify(await idle.drawn())).toContain('Enter')
  await idle.press({ key: 'viewer-approve' })
  expect(rec.toasts).toContain('Plan approved (rev 1).')
  await idle.unmount()
  const after = await mountPane($, 20, {}, false)
  expect(await after.find({ key: 'viewer-approve' })).toBeUndefined()
  expect(await after.find({ key: 'viewer-open' })).toBeDefined()
  await after.unmount()
  // Focused, Enter presses the focused button, so the item is the hotkey `a`.
  await $.tool.call({ tool: TOOL, op: 'set', title: 'Next', nodes: [{ title: 'A', owner: 'user' }] })
  const focused = await mountPane($, 20, {}, true)
  expect((await focused.find({ key: 'viewer-approve' }))?.props.hotkey).toBe('a')
})

test('the Approve item shows with the web viewer off, and a plan that is not waiting shows none', { options: { webViewer: false } }, async ($, on) => {
  setup(on)
  await startInteractive($, on)
  const empty = await mountPane($)
  expect(await empty.find({ key: 'viewer-approve' })).toBeUndefined()
  await empty.unmount()
  await $.tool.call(BIG_SET)
  const ui = await mountPane($)
  expect(await ui.find({ key: 'viewer-approve' })).toBeDefined()
  expect(await ui.find({ key: 'viewer-open' })).toBeUndefined()
})

test('Open asks the server to focus an open viewer tab and then does not open a new one', async ($, on) => {
  const rec = recordPress(on)
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  await startInteractive($, on)
  runResult = ran(0, '{"focused":true,"port":47390}\n')
  const ui = await mountPane($, 20, {}, false)
  await ui.press({ key: 'viewer-open' })
  const started = commands.find(c => c[0] === 'node')
  expect(started?.slice(2, 4)).toEqual(['--ensure', '--dir'])
  expect(started?.[started.indexOf('--focus') + 1]).toBe('sess-1')
  expect(commands.some(c => c[0] === 'open')).toBe(false)
  expect(rec.toasts).toEqual(['Showing this session in your open viewer tab.'])
  expect((await $.command.run(todo('web'))).text).toBe('Showing this session in your open viewer tab.')
})

test('Copy and /todo c never pass --focus, so they mint a fresh link', async ($, on) => {
  recordPress(on)
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  await startInteractive($, on)
  runResult = ran(0, `{"url":"${TOKEN_URL}"}\n`)
  await $.command.run(todo('copy'))
  const started = commands.filter(c => c[0] === 'node')
  expect(started).toHaveLength(1)
  expect(started[0]).not.toContain('--focus')
})

test('overlapping snapshot writes and the tombstone settle on the tombstone with the latest plan', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  await startInteractive($, on)
  // The next write lands many turns late, behind the later ones.
  fsDelays = [600]
  await $.tool.call(SET)
  await $.tool.call({ ...SET, title: 'Second' })
  await $.session.end({ reason: 'other', sessionId: 'sess-1', resume: { id: 'sess-1' } } as Parameters<typeof $.session.end>[0])
  await settleLong()
  await settleLong()
  expect(files.length).toBeGreaterThan(2)
  expect(JSON.parse(files.at(-1)?.text ?? '{}')).toMatchObject({ ended: true, plan: { title: 'Second' } })
})

test('a failing snapshot write leaves the status line and the gate working', async ($, on) => {
  const { statuses, logs } = setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  on('tool.call', { tool: 'Edit' }, async () => ({ result: 'edited' }))
  await startInteractive($, on)
  fsFail = true
  await $.tool.call(SET)
  await settleLong()
  expect(statuses.at(-1)).toBe('Plan 0/3 · Outline')
  expect(logs.some(l => l.includes('snapshot threw'))).toBe(true)
  const allowed = await $.tool.call({ tool: 'Edit', file_path: '/x', old_string: 'a', new_string: 'b' })
  expect(allowed.deny).toBeUndefined()
})

test('the pane footer names the key that works where the keyboard is', async ($, on) => {
  setup(on)
  await $.tool.call(SET)
  // A hotkey presses only while the pane holds focus: focused, the footer draws `w: Open`; from the
  // prompt it draws the command that does the same, `/todo w: Open`, and carries no hotkey.
  const focused = await mountPane($, 20, {}, true)
  const open = await focused.find({ key: 'viewer-open' })
  expect(open?.props.plain).toBe(true)
  expect(open?.props.hotkey).toBe('w')
  expect(JSON.stringify(await focused.drawn())).not.toContain('/todo w')
  await focused.unmount()
  const unfocused = await mountPane($, 20, {}, false)
  const idle = await unfocused.find({ key: 'viewer-open' })
  expect(idle?.props.plain).toBe(true)
  expect(idle?.props.hotkey).toBeUndefined()
  expect(JSON.stringify(await unfocused.drawn())).toContain('/todo w')
})

test('the unfocused footer Open button still presses, as a click does', async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  runResult = ran(0, `{"url":"${TOKEN_URL}"}\n`)
  recordPress(on)
  const ui = await mountPane($, 20, {}, false)
  await ui.press({ key: 'viewer-open' })
  expect(commands.some(c => c[0] === 'open' && c[1] === TOKEN_URL)).toBe(true)
  // The port is known now, so Copy is drawn too, naming its command while unfocused.
  const copy = await ui.find({ key: 'viewer-copy' })
  expect(copy?.props.hotkey).toBeUndefined()
  expect(JSON.stringify(await ui.drawn())).toContain('/todo c')
})

// ---- the approval rule and the settings file, end to end -------------------------------------

test('a small plan does not deny Edit, a big one does, and the settings file changes the rule at the next plan change', async ($, on) => {
  await gateSetup($, on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  const small = await $.tool.call({ tool: TOOL, op: 'set', title: 'Small', nodes: [{ title: 'A' }, { title: 'B' }] })
  expect(String(small.result)).toContain('needs no approval')
  expect(String(small.result)).not.toContain('waiting for the user')
  expect((await $.tool.call(EDIT)).deny).toBeUndefined()
  const five = Array.from({ length: 5 }, (_, i) => ({ title: `Step ${i + 1}` }))
  const big = await $.tool.call({ tool: TOOL, op: 'set', title: 'Big', nodes: five })
  expect(String(big.result)).toContain("waiting for the user's approval")
  expect(String((await $.tool.call(EDIT)).deny)).toContain('waiting for the user')
  // The file raises the threshold to 8 steps: the next change of the same plan no longer waits.
  disk['/cfg/todo-list/settings.json'] = '{"v":2,"approvalRule":{"minSteps":8,"nested":true,"parallel":true,"userSteps":true}}'
  const again = await $.tool.call({ tool: TOOL, op: 'set', title: 'Big again', nodes: five })
  expect(String(again.result)).toContain('needs no approval')
  expect((await $.tool.call(EDIT)).deny).toBeUndefined()
})

test('settings file overrides: enforce off lets Edit through, a broken file or a removed file falls back to the options', async ($, on) => {
  await gateSetup($, on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  disk['/cfg/todo-list/settings.json'] = '{"enforce":false}'
  await $.turn.start({ text: 'edit a file', turnId: 't1' })
  expect((await $.tool.call(EDIT)).deny).toBeUndefined()
  disk['/cfg/todo-list/settings.json'] = '{not json'
  await $.turn.start({ text: 'again', turnId: 't2' })
  expect(String((await $.tool.call(EDIT)).deny)).toContain('plan')
  disk['/cfg/todo-list/settings.json'] = '{"enforce":false}'
  await $.turn.start({ text: 'once more', turnId: 't3' })
  expect((await $.tool.call(EDIT)).deny).toBeUndefined()
  // A removed file means no overrides: the plugin option (enforce on) applies again.
  delete disk['/cfg/todo-list/settings.json']
  await $.turn.start({ text: 'last', turnId: 't4' })
  expect(String((await $.tool.call(EDIT)).deny)).toContain('plan')
})

// panelPosition "bottom": the plan is this plugin's row of the AbovePrompt band and never a Pane.
const drawBand = async ($: Engine, hasSurvey = false): Promise<string> =>
  JSON.stringify(
    await $.ui.render({
      surface: 'terminal',
      component: 'AbovePrompt',
      requestId: 'band',
      viewport: { columns: 80, rows: 30 },
      props: { hasSurvey, isCollapsed: false, isWorking: false, maxRows: 12, bodyColumns: 70, scroll: { offset: 0, bodyRows: 12 }, view: {} },
    }),
  )

test('bottom mode: /todo shows the plan in the band, opens no pane and gives no dock tip', { options: { panelPosition: 'bottom' } }, async ($, on) => {
  setup(on)
  const opened = await startInteractive($, on)
  await $.tool.call(SET)
  expect(await drawBand($)).not.toContain('Outline')
  const out = await $.command.run(todo(''))
  expect(out.text).toBe('Plan shown above the prompt.')
  expect(opened).toEqual([])
  const band = await drawBand($)
  expect(band).toContain('Outline')
  expect(band).toContain('╭')
  expect(band).toContain('╰')
  expect(band).toContain('│ ')
  expect(band).not.toContain('"position":"absolute"')
  expect(band).toContain('×')
  expect(band).not.toContain('Hide')
  expect(await drawBand($, true)).not.toContain('Outline')
})

test('bottom mode: the band is framed like the pane and its × hides it until the next /todo', { options: { panelPosition: 'bottom' } }, async ($, on) => {
  setup(on)
  await startInteractive($, on)
  await $.tool.call(SET)
  await $.command.run(todo(''))
  const ui = await $.ui.mount({
    plugin: 'todo-list',
    surface: 'terminal',
    component: 'AbovePrompt',
    requestId: 'band-mount',
    viewport: { columns: 80, rows: 30 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 12, bodyColumns: 70, scroll: { offset: 0, bodyRows: 12 }, view: {} },
  })
  expect(await ui.find({ key: 'band-close-button' })).toBeDefined()
  await ui.press({ key: 'band-close-button' })
  expect(await drawBand($)).not.toContain('Outline')
  await $.command.run(todo(''))
  expect(await drawBand($)).toContain('Outline')
})

test('bottom mode: autoOpenPane shows the band at session.start and opens no pane, now or at the first prompt', { options: { panelPosition: 'bottom', autoOpenPane: true } }, async ($, on) => {
  setup(on)
  on('prompt.submit', async (_$, e) => ({ text: e.text, context: e.context }))
  const opened = await startInteractive($, on)
  expect(opened).toEqual([])
  await $.tool.call(SET)
  expect(await drawBand($)).toContain('Outline')
  await $.prompt.submit({ text: 'one', wait: false, origin: USER })
  expect(opened).toEqual([])
})

test('auto mode: the band stays empty and /todo opens the pane', async ($, on) => {
  setup(on)
  const opened = await startInteractive($, on)
  await $.tool.call(SET)
  expect((await $.command.run(todo(''))).text).toBe('Plan pane opened.')
  expect(opened).toEqual(['todo'])
  expect(await drawBand($)).not.toContain('Outline')
})

test('a settings file that switches to bottom closes the open pane and shows the band', { options: { approval: false } }, async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  const calls = recordPane(on, true)
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: { command: 'todo' } }))
  await $.session.start({ cwd: '/work/app', isInteractive: true, surface: 'terminal' })
  await $.tool.call(SET)
  disk['/cfg/todo-list/settings.json'] = '{"v":2,"panelPosition":"bottom"}'
  await $.turn.start({ text: 'go', turnId: 't1' })
  expect(calls).toContain('close todo')
  expect(await drawBand($)).toContain('Outline')
})

test('a switch to auto made between prompts is applied at prompt.submit, where the open is asked', { options: { approval: false, panelPosition: 'bottom' } }, async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: { command: 'todo' } }))
  on('prompt.submit', async (_$, e) => ({ text: e.text, context: e.context }))
  let placed = false
  on('ui.panes', async () => ({ value: placed ? [{ id: 'todo', title: 'Plan', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  const opened: string[] = []
  on('ui.open', async (_$, e) => {
    opened.push(e.id)
    placed = true

    return { value: { isPlaced: true as const } }
  })
  await $.session.start({ cwd: '/work/app', isInteractive: true, surface: 'terminal' })
  await $.tool.call(SET)
  await $.command.run(todo(''))
  expect(await drawBand($)).toContain('Outline')
  disk['/cfg/todo-list/settings.json'] = '{"v":2,"panelPosition":"auto"}'
  await $.prompt.submit({ text: 'go', wait: false, origin: USER })
  expect(opened).toEqual(['todo'])
  expect(await drawBand($)).not.toContain('Outline')
})

test('a switch to auto whose open stays unplaced arms the next prompt to open it again', { options: { approval: false, panelPosition: 'bottom' } }, async ($, on) => {
  setup(on)
  env = { CLAUDE_CONFIG_DIR: '/cfg' }
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: { command: 'todo' } }))
  on('prompt.submit', async (_$, e) => ({ text: e.text, context: e.context }))
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  let listed = false
  on('ui.panes', async () => ({ value: listed ? [{ id: 'todo', title: 'Plan', isShown: true, isFocused: false, isPlaced: false }] : [] }))
  const opened: string[] = []
  on('ui.open', async (_$, e) => {
    opened.push(e.id)
    listed = true

    return { value: { isPlaced: false as const, reason: 'narrow' } }
  })
  await $.session.start({ cwd: '/work/app', isInteractive: true, surface: 'terminal' })
  await $.tool.call(SET)
  await $.command.run(todo(''))
  disk['/cfg/todo-list/settings.json'] = '{"v":2,"panelPosition":"auto"}'
  await $.turn.start({ text: 'go', turnId: 't1' })
  expect(opened).toEqual(['todo'])
  await $.prompt.submit({ text: 'go', wait: false, origin: USER })
  expect(opened).toEqual(['todo', 'todo'])
})
