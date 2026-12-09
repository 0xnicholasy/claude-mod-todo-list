// The workflow builder through the hooks: the approval gate, the inbox poll and what Claude is told.
import type { CommandRunInput, On, PromptAutocompleteInput, PromptAutocompleteResult } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'
import { MAX_INBOX_FILE_BYTES } from './edits'

const TOOL = 'mcp__todo-list__plan' as const
const DIR = '/cfg/todo-list/sessions'
const INBOX = `${DIR}/sess-1.inbox.jsonl`
const ACK = `${DIR}/sess-1.ack.json`
const URL = 'http://127.0.0.1:47390/?c=abcdefghij0123456789_-ABCDEF'
const SET = { tool: TOOL, op: 'set', title: 'Ship', nodes: [{ title: 'Design' }, { title: 'Build', owner: 'user' }] }
// The settings file is not read with the web viewer off, so those tests run on the default rule and need a plan of 10 work steps.
const BIG_SET = { tool: TOOL, op: 'set', title: 'Ship', nodes: Array.from({ length: 10 }, (_, i) => ({ title: `Step ${i + 1}` })) }
const EDIT = { tool: 'Edit', file_path: '/x', old_string: 'a', new_string: 'b' } as const

type World = {
  disk: Record<string, string>
  rows: string[]
  logs: string[]
  submitted: string[]
  commands: string[][]
  clock: ReturnType<typeof mock.clock>
  failAck: boolean
  submitFails: boolean
  toasts: string[]
  suggested: string[]
  suggestRefusals: number
}

const STRICT_SETTINGS = '{"v":2,"approvalRule":{"minSteps":5,"nested":true,"parallel":true,"userSteps":true}}'

// The world beneath the mod. `disk` is what $.fs reads back; the viewer's inbox is a line in it.
const world = (on: On): World => {
  const w: World = { disk: {}, rows: [], logs: [], submitted: [], commands: [], clock: mock.clock(on), failAck: false, submitFails: false, toasts: [], suggested: [], suggestRefusals: 0 }
  on('session.id', async () => ({ value: 'sess-1' }))
  on('session.cwd', async () => ({ value: '/work/app' }))
  on('process.run', async (_$, e) => {
    w.commands.push([...e.argv])
    const [program, name] = e.argv
    const out = program === 'printenv' ? (name === 'CLAUDE_CONFIG_DIR' ? '/cfg\n' : '') : program === 'uname' ? 'Darwin\n' : `{"url":"${URL}"}\n`
    const code = program === 'printenv' && name !== 'CLAUDE_CONFIG_DIR' ? 1 : 0

    return { value: { exitCode: code, stdout: out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.write', async (_$, e) => {
    if (w.failAck && e.path === ACK) throw new Error('disk full')
    w.disk[e.path] = e.text

    return { value: undefined }
  })
  // These tests are about the draft and approved mechanics, so the mod finds a settings file with the strict rule of
  // version 1 (small, nested, parallel and user-owned plans wait) unless a test writes its own.
  const isSettings = (path: string): boolean => path.endsWith('/todo-list/settings.json')
  on('fs.exists', async (_$, e) => ({ value: w.disk[e.path] !== undefined || isSettings(e.path) }))
  on('fs.read', async (_$, e) => ({ value: w.disk[e.path] ?? (isSettings(e.path) ? STRICT_SETTINGS : '') }))
  on('session.append', async (_$, e, next) => {
    w.rows.push(JSON.stringify(e.message.content))

    return next(e)
  })
  on('prompt.submit', async (_$, e) => {
    if (w.submitFails) throw new Error('host refused')
    w.submitted.push(e.text)

    return { text: e.text, context: e.context }
  })
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('store.get', async () => ({ value: undefined }))
  on('prompt.compose', async () => ({ sections: [] }))
  on('tool.call', { tool: 'Edit' }, async () => ({ result: 'edited' }))
  on('tool.call', { tool: 'Bash' }, async () => ({ result: 'ran' }))
  on('tool.call', { tool: 'Agent' }, async () => ({ result: 'spawned' }))
  on('tool.call', { tool: 'Read' }, async () => ({ result: 'read' }))
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('session.end', async (_$, e) => ({ sessionId: e.sessionId }))
  on('command.register', async () => ({ value: { command: 'todo' } }))
  on('ui.panes', async () => ({ value: [] }))
  on('ui.toast', async (_$, e, next) => {
    w.toasts.push(e.text)

    return next(e)
  })
  on('prompt.suggest', async (_$, e) => {
    if (w.suggestRefusals > 0) {
      w.suggestRefusals -= 1

      return { isShown: false }
    }
    w.suggested.push(e.text)

    return { isShown: true }
  })
  on('prompt.autocomplete', async () => ({ suggestions: [{ text: 'engine-row' }] }))
  on('ui.log', async (_$, e, next) => {
    w.logs.push(e.text)

    return next(e)
  })

  return w
}

const start = async ($: Engine, on: On, isInteractive = true): Promise<World> => {
  const w = world(on)
  await $.session.start({ cwd: '/work/app', isInteractive, surface: 'terminal' })
  await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], outputStyle: null, traits: [], tools: ['Read', 'Edit', 'Bash', 'Agent', TOOL] })

  return w
}

const todo = (args: string): CommandRunInput => ({ command: 'todo', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
const show = async ($: Engine): Promise<string> => String((await $.tool.call({ tool: TOOL, op: 'show' })).result)
const isDenied = async ($: Engine, tool: 'Edit' | 'Bash' | 'Agent'): Promise<boolean> => {
  const call = tool === 'Edit' ? EDIT : tool === 'Bash' ? { tool: 'Bash', command: 'ls' } : { tool: 'Agent', prompt: 'x', description: 'x', subagent_type: 'general-purpose' }
  const out = await $.tool.call(call as Parameters<typeof $.tool.call>[0])

  return typeof out.deny === 'string' && out.deny.includes('waiting for the user')
}
// The viewer appends a batch to the inbox; the poll applies it on the next tick.
const send = async (w: World, seq: number, ops: unknown[]): Promise<void> => {
  w.disk[INBOX] = `${w.disk[INBOX] ?? ''}${JSON.stringify({ seq, at: 0, baseRev: 99, ops })}\n`
  await w.clock.advance(1000)
}
const ackOf = (w: World): { seq: number; results: Array<{ seq: number; ok: boolean; error?: string }> } =>
  JSON.parse(w.disk[ACK] ?? '{"seq":0,"results":[]}')

test('while the plan is a draft Edit, Bash and Agent are denied and the plan tool still answers', async ($, on) => {
  await start($, on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(SET)
  expect(await isDenied($, 'Edit')).toBe(true)
  expect(await isDenied($, 'Bash')).toBe(true)
  expect(await isDenied($, 'Agent')).toBe(true)
  expect(await show($)).toContain('1 [pending] Design')
  expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).result).toBe('read')
})

test('the plan tool tells Claude to stop and ask for approval while the plan is a draft', async ($, on) => {
  await start($, on)
  expect(String((await $.tool.call(SET)).result)).toContain("waiting for the user's approval")
})

test('a non-interactive session is never blocked by approval', async ($, on) => {
  await start($, on, false)
  await $.tool.call(SET)
  expect((await $.tool.call(EDIT)).result).toBe('edited')
})

test('the approval option off, or /todo approval off, lifts the gate', async ($, on) => {
  await start($, on)
  await $.tool.call(SET)
  expect(await isDenied($, 'Edit')).toBe(true)
  await $.command.run(todo('approval off'))
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  await $.command.run(todo('approval on'))
  expect(await isDenied($, 'Edit')).toBe(true)
})

test('approval off in the plugin options never blocks', { options: { approval: false } }, async ($, on) => {
  await start($, on)
  await $.tool.call(SET)
  expect((await $.tool.call(EDIT)).result).toBe('edited')
})

test('/todo approve opens the gate; a status change keeps it open, a title change by Claude closes it again', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  expect((await $.command.run(todo('approve'))).text).toBe('Plan approved (rev 1).')
  await w.clock.advance(1)
  expect(w.submitted[0]).toContain('I approved the plan (rev 1)')
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  await $.tool.call({ tool: TOOL, op: 'update', updates: [{ id: '1', status: 'in_progress' }] })
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  await $.tool.call({ tool: TOOL, op: 'update', updates: [{ id: '1', title: 'Design again' }] })
  expect(await isDenied($, 'Edit')).toBe(true)
})

test('Claude cannot mark a user-owned step done through the plan tool', async ($, on) => {
  await start($, on)
  await $.tool.call(SET)
  const out = String((await $.tool.call({ tool: TOOL, op: 'update', updates: [{ id: '2', status: 'completed' }] })).result)
  expect(out).toContain('Error: Step 2 is owned by the user')
  expect(await show($)).toContain('2 [pending] (owner: user) Build')
})

test('a batch from the viewer is applied, acked, and Claude is told what the user changed', async ($, on) => {
  const w = await start($, on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(SET)
  w.rows.length = 0
  await send(w, 1, [
    { op: 'add', parent: null, node: { title: 'Ship it', owner: 'user' } },
    { op: 'update', id: '1', patch: { detail: 'sketch first' } },
  ])
  expect(ackOf(w)).toEqual({ seq: 1, results: [{ seq: 1, ok: true }] })
  expect(await show($)).toContain('3 [pending] (owner: user) Ship it')
  const note = w.rows.join('\n')
  expect(note).toContain('The user edited the plan in the workflow builder')
  expect(note).toContain('added 3 \\"Ship it\\"')
  expect(note).toContain('changed how of 1')
})

test('an edit that the change list fully names omits the tree; a structural edit or an unknown plan sends it', async ($, on) => {
  const w = await start($, on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(SET)
  w.rows.length = 0
  await send(w, 1, [{ op: 'update', id: '1', patch: { status: 'in_progress' } }])
  expect(w.rows.join('\n')).toContain('set status of 1 to in_progress')
  expect(w.rows.join('\n')).not.toContain('Current plan')
  w.rows.length = 0
  await send(w, 2, [{ op: 'add', parent: null, node: { title: 'Ship it' } }])
  expect(w.rows.join('\n')).toContain('Current plan')
  expect(w.rows.join('\n')).toContain('Ship it')
})

// A test using this registers on('session.compact', ...) before start.
const compact = async ($: Engine): Promise<void> => {
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
}

test('after a compaction a status-only viewer edit sends the tree, because the model no longer holds the plan', async ($, on) => {
  on('session.compact', async (_$, e) => ({ messages: e.messages }))
  const w = await start($, on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(SET)
  await compact($)
  w.rows.length = 0
  await send(w, 1, [{ op: 'update', id: '2', patch: { status: 'blocked' } }])
  expect(w.rows.join('\n')).toContain('set status of 2 to blocked')
  expect(w.rows.join('\n')).toContain('Current plan')
  // The note carried the tree, so the next status-only edit is short again.
  w.rows.length = 0
  await send(w, 2, [{ op: 'update', id: '2', patch: { status: 'pending' } }])
  expect(w.rows.join('\n')).not.toContain('Current plan')
})

test('after a compaction a plan tool update answers with the full tree, then with the short line', async ($, on) => {
  on('session.compact', async (_$, e) => ({ messages: e.messages }))
  await start($, on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(SET)
  const update = { tool: TOOL, op: 'update', updates: [{ id: '1', status: 'in_progress' }] }
  expect(String((await $.tool.call(update)).result)).not.toContain('2 [pending]')
  await compact($)
  const full = String((await $.tool.call({ ...update, updates: [{ id: '1', status: 'completed' }] })).result)
  expect(full).toContain('2 [pending] (owner: user) Build')
  const short = String((await $.tool.call({ ...update, updates: [{ id: '2', status: 'in_progress' }] })).result)
  expect(short).not.toContain('1 [completed]')
})

test('a viewer edit that reopens a step inside a collapsed finished subtree sends the tree', async ($, on) => {
  const w = await start($, on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  const nodes = [{ title: 'Group', children: [{ title: 'Part A' }, { title: 'Part B' }] }, { title: 'Next', children: [{ title: 'Part C' }] }]
  await $.tool.call({ tool: TOOL, op: 'set', title: 'Nested', nodes })
  await $.tool.call({ tool: TOOL, op: 'update', updates: [{ id: '1.1', status: 'completed' }, { id: '1.2', status: 'completed' }, { id: '2.1', status: 'in_progress' }] })
  expect(await show($)).toContain('2 finished sub-steps hidden')
  w.rows.length = 0
  await send(w, 1, [{ op: 'update', id: '1.2', patch: { status: 'pending' } }])
  expect(w.rows.join('\n')).toContain('set status of 1.2 to pending')
  expect(w.rows.join('\n')).toContain('Current plan')
  expect(w.rows.join('\n')).toContain('1.2 [pending] Part B')
})

test('the viewer approving applies only with the current rev, and a stale rev is refused in the ack', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  await send(w, 1, [{ op: 'approve', rev: 0 }])
  expect(ackOf(w).results[0]).toEqual({ seq: 1, ok: false, error: 'The plan changed since you looked; review it again.' })
  expect(await isDenied($, 'Edit')).toBe(true)
  await send(w, 2, [{ op: 'approve', rev: 1 }])
  expect(ackOf(w).results.at(-1)).toEqual({ seq: 2, ok: true })
  expect((await $.tool.call(EDIT)).result).toBe('edited')
  // Idle at approval: Claude starts by a prompt. It holds the plan from its set call, so the prompt does not repeat it.
  expect(w.submitted[0]).toBe('I approved the plan (rev 1) in the workflow builder. Start the work now and follow it.')
})

test('an approval while Claude is working is a note, not a new prompt', async ($, on) => {
  const w = await start($, on)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(SET)
  w.rows.length = 0
  await send(w, 1, [{ op: 'approve', rev: 1 }])
  expect(w.submitted).toEqual([])
  expect(w.rows.join('\n')).toContain('I approved the plan (rev 1)')
})

test('a message from the viewer reaches Claude without the plan it already holds', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  await send(w, 1, [{ op: 'message', text: 'skip the tests' }])
  expect(w.submitted[0]).toBe('Message from the workflow builder: skip the tests')
})

test('one invalid op rejects the whole batch and the plan is unchanged', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  const before = await show($)
  await send(w, 1, [{ op: 'add', parent: null, node: { title: 'Fine' } }, { op: 'update', id: '99', patch: { title: 'x' } }])
  expect(ackOf(w).results[0]?.ok).toBe(false)
  expect(ackOf(w).results[0]?.error).toContain('unknown id "99"')
  expect(await show($)).toBe(before)
})

test('a batch already acked is not applied again after a reload, a newer one is', async ($, on) => {
  const w = world(on)
  w.disk[ACK] = JSON.stringify({ seq: 1, results: [{ seq: 1, ok: true }] })
  w.disk[INBOX] = `${JSON.stringify({ seq: 1, at: 0, baseRev: 99, ops: [{ op: 'add', parent: null, node: { title: 'Replayed' } }] })}\n`
  await $.session.start({ cwd: '/work/app', isInteractive: true, surface: 'terminal' })
  await w.clock.advance(1000)
  expect(await show($)).toContain('No plan yet')
  await send(w, 2, [{ op: 'add', parent: null, node: { title: 'New' } }])
  expect(await show($)).toContain('1 [pending] New')
  expect(await show($)).not.toContain('Replayed')
})

test('a user edit never changes the approval state', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  await send(w, 1, [{ op: 'approve', rev: 1 }])
  await send(w, 2, [{ op: 'add', parent: null, node: { title: 'Mine' } }])
  expect((await $.tool.call(EDIT)).result).toBe('edited')
})

test('the builder opens once, on the first draft of the session', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  await $.tool.call({ ...SET, title: 'Ship again' })
  await w.clock.advance(10)
  expect(w.commands.filter(c => c[0] === 'open' && c[1] === URL)).toHaveLength(1)
})

test('the builder stays closed when the openBuilder option is off', { options: { openBuilder: false } }, async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  await w.clock.advance(10)
  expect(w.commands.some(c => c[0] === 'open')).toBe(false)
})

test('the snapshot carries rev, approval, owner and the ack for the viewer', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  await send(w, 1, [{ op: 'update', id: '1', patch: { owner: 'both' } }])
  await w.clock.advance(10)
  const snap = JSON.parse(w.disk[`${DIR}/sess-1.json`] ?? '{}')
  expect(snap).toMatchObject({ v: 2, approvalRequired: true, canEdit: true, lastAck: { seq: 1, ok: true } })
  expect(snap.plan).toMatchObject({ rev: 2, approval: { state: 'draft' } })
  expect(snap.plan.nodes[0]).toMatchObject({ owner: 'both', editedBy: 'user' })
})

// ---- review fixes ----------------------------------------------------------------------------

test('H3: while the plan waits a subagent and an MCP tool are denied, reads and the plan tool are not', async ($, on) => {
  await start($, on)
  await $.tool.call(SET)
  const sub = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-1' } as Parameters<typeof $.tool.call>[0])
  expect(String(sub.deny)).toContain('waiting for the user')
  const mcp = await $.tool.call({ tool: 'mcp__github__create_issue', title: 'x' } as Parameters<typeof $.tool.call>[0])
  expect(String(mcp.deny)).toContain('waiting for the user')
  expect((await $.tool.call({ tool: 'Read', file_path: '/x', agentId: 'sub-1' } as Parameters<typeof $.tool.call>[0])).result).toBe('read')
})

test('H4: a tool call that writes into the builder folder is denied even in an approved plan', async ($, on) => {
  await start($, on, false)
  await $.tool.call(SET)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).result).toBe('ran')
  for (const command of ['echo {} >> /cfg/todo-list/sessions/sess-1.inbox.jsonl', 'rm ~/.claude/todo-list/viewer.json']) {
    const out = await $.tool.call({ tool: 'Bash', command })
    expect(out.deny).toBe("The workflow builder's files are written only by the builder and this mod.")
  }
  const write = await $.tool.call({ tool: 'Write', file_path: '/cfg/todo-list/sessions/sess-1.ack.json', content: '{}' })
  expect(write.deny).toContain('written only by the builder')
  const sub = await $.tool.call({ tool: 'Bash', command: 'echo x > /cfg/todo-list/sessions/sess-1.inbox.jsonl', agentId: 'sub-1' } as Parameters<typeof $.tool.call>[0])
  expect(sub.deny).toContain('written only by the builder')
})

test('H4: files elsewhere that share the builder file names, or text that mentions them, are not blocked', async ($, on) => {
  await start($, on, false)
  await $.tool.call(SET)
  for (const command of ['cat x > a.ack.json', 'grep -rn "viewer.json" .', 'echo {} > public/viewer.json']) {
    expect((await $.tool.call({ tool: 'Bash', command })).result).toBe('ran')
  }
  const edit = await $.tool.call({ ...EDIT, file_path: '/repo/README.md', new_string: 'The inbox is ~/.claude/todo-list/sessions/<id>.inbox.jsonl' })
  expect(edit.deny).toBeUndefined()
})

test('H12: with the web viewer off the wait text names only /todo approve', { options: { webViewer: false } }, async ($, on) => {
  await start($, on)
  await $.tool.call(BIG_SET)
  const out = await $.tool.call(EDIT)
  expect(String(out.deny)).toContain('/todo approve')
  expect(String(out.deny)).not.toContain('/todo web')
})

test('H12: with the web viewer on the wait text names both ways out', async ($, on) => {
  await start($, on)
  await $.tool.call(SET)
  expect(String((await $.tool.call(EDIT)).deny)).toContain('Approve it in the workflow builder (/todo web) or the user can type /todo approve.')
})

test('H9: a refused prompt falls back to a note and the ack carries a warning; a started turn stops later messages from submitting', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  w.submitFails = true
  await send(w, 1, [{ op: 'message', text: 'first' }])
  expect(w.submitted).toEqual([])
  expect(w.rows.join('\n')).toContain('Message from the workflow builder: first')
  expect(ackOf(w).results[0]).toMatchObject({ seq: 1, ok: true })
  expect(JSON.stringify(ackOf(w).results[0])).toContain('warning')
  w.submitFails = false
  await send(w, 2, [{ op: 'message', text: 'second' }])
  expect(w.submitted).toHaveLength(1)
  await send(w, 3, [{ op: 'message', text: 'third' }])
  expect(w.submitted).toHaveLength(1)
  expect(w.rows.join('\n')).toContain('Message from the workflow builder: third')
})

test('H10: an ack that could not be written is retried on the next tick', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  w.failAck = true
  await send(w, 1, [{ op: 'add', parent: null, node: { title: 'Mine' } }])
  expect(w.disk[ACK]).toBeUndefined()
  w.failAck = false
  await w.clock.advance(1000)
  expect(ackOf(w).seq).toBe(1)
  expect(await show($)).toContain('Mine')
})

test('H13: a TaskUpdate status change on a user-owned step is refused and Claude is told', async ($, on) => {
  on('classic.PostToolUse', async () => ({}))
  const w = await start($, on)
  w.rows.length = 0
  const done = async (tool: string, input: object, response: object): Promise<void> => {
    await $.classic.PostToolUse({ tool_name: tool, tool_use_id: 'u1', tool_input: input, tool_response: response } as never)
  }
  await done('TaskCreate', { subject: 'Review' }, { task: { id: '5', subject: 'Review' } })
  await send(w, 1, [{ op: 'update', id: '1', patch: { owner: 'user' } }])
  w.rows.length = 0
  await done('TaskUpdate', { taskId: '5', status: 'completed' }, { success: true, taskId: '5', updatedFields: ['status'], statusChange: { from: 'pending', to: 'completed' } })
  expect(w.rows.join('\n')).toContain('Step 1 is owned by the user; your status change was not applied.')
  expect((await show($))).toContain('1 [pending]')
})

test('H16: a non-interactive session or one with the viewer off cannot be edited', async ($, on) => {
  const w = await start($, on, false)
  await $.tool.call(SET)
  await w.clock.advance(10)
  expect(JSON.parse(w.disk[`${DIR}/sess-1.json`] ?? '{}').canEdit).toBe(false)
})

test('H17: the sessions folder is created owner-only before the first snapshot write', async ($, on) => {
  const w = await start($, on)
  expect(w.commands).toContainEqual(['mkdir', '-m', '700', '-p', DIR])
})

test('a headless session is not gated by approval even when the settings sync throws at session start', async ($, on) => {
  const w = world(on)
  let failed = false
  on('state.get', async (_$, e, next) => {
    // A malformed value makes the first settings read (the sync at session start) throw; a hook that threw would be skipped.
    if (e.key === 'settings' && !failed) {
      failed = true

      return { value: { value: null, version: 1 } }
    }

    return next(e)
  })
  await $.session.start({ cwd: '/work/app', isInteractive: false, surface: 'terminal' })
  expect(failed).toBe(true)
  expect(w.logs.some(line => line.includes('settings threw'))).toBe(true)
  await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], outputStyle: null, traits: [], tools: ['Read', 'Edit', 'Bash', 'Agent', TOOL] })
  await $.tool.call(SET)
  expect((await $.tool.call(EDIT)).result).toBe('edited')
})

test('the inbox cap is above the largest file the viewer server writes', () => {
  // viewer/server.mjs: appends stop at MAX_INBOX_BYTES (1 MiB); one stored line is a MAX_BODY_BYTES (64 KiB)
  // body plus its seq, at and newline wrapper.
  expect(MAX_INBOX_FILE_BYTES > 1024 * 1024 + 64 * 1024 + 1024).toBe(true)
})

test('an inbox file over the size cap is not read, and is logged once per episode', async ($, on) => {
  const w = world(on)
  let size = MAX_INBOX_FILE_BYTES + 1
  on('fs.stat', async (_$, e) => {
    if (e.path !== INBOX) throw new Error('ENOENT')

    return { value: { kind: 'file', size, mtimeMs: 0, isLink: false } }
  })
  await $.session.start({ cwd: '/work/app', isInteractive: true, surface: 'terminal' })
  await $.tool.call(SET)
  await send(w, 1, [{ op: 'add', parent: null, node: { title: 'Big' } }])
  await w.clock.advance(3000)
  expect(await show($)).not.toContain('Big')
  expect(w.logs.filter(line => line.includes('inbox file is')).length).toBe(1)
  size = MAX_INBOX_FILE_BYTES
  await w.clock.advance(1000)
  expect(await show($)).toContain('Big')
  size = MAX_INBOX_FILE_BYTES + 1
  await w.clock.advance(3000)
  expect(w.logs.filter(line => line.includes('inbox file is')).length).toBe(2)
})

const TURN_END = { reason: 'answer', answer: 'Approve the plan to start.', durationMs: 1, isAborted: false, turnId: 't1' } as const
// The test engine raises prompt.autocomplete, but its types list only the events a plugin's `$` carries.
const autocomplete = ($: Engine, input: PromptAutocompleteInput): Promise<PromptAutocompleteResult> =>
  // unknown: bridges that gap for this one event; the input and the result stay typed.
  ($.prompt as unknown as { autocomplete: (e: PromptAutocompleteInput) => Promise<PromptAutocompleteResult> }).autocomplete(input)

test('/todo a approves as /todo approve does', async ($, on) => {
  const w = await start($, on)
  await $.tool.call(SET)
  expect((await $.command.run(todo('a'))).text).toBe('Plan approved (rev 1).')
  await w.clock.advance(1)
  expect(w.submitted[0]).toContain('I approved the plan (rev 1)')
  expect((await $.tool.call(EDIT)).result).toBe('edited')
})

test('a waiting plan turns the engine suggestion into /todo approve, and only while it waits', async ($, on) => {
  const w = await start($, on)
  await $.prompt.suggest({ text: 'run the tests', origin: { kind: 'suggestion' } })
  await $.tool.call(SET)
  await $.prompt.suggest({ text: 'run the tests', origin: { kind: 'suggestion' } })
  await $.prompt.suggest({ text: 'from a plugin', origin: { kind: 'plugin', name: 'other' } })
  await $.command.run(todo('approve'))
  await $.prompt.suggest({ text: 'run the tests', origin: { kind: 'suggestion' } })
  expect(w.suggested).toEqual(['run the tests', '/todo approve', 'from a plugin', 'run the tests'])
})

test('the main turn ending with a waiting plan proposes /todo approve; a subagent turn does not', async ($, on) => {
  on('turn.complete', async () => ({ text: '' }))
  const w = await start($, on)
  await $.tool.call(SET)
  await $.turn.complete({ ...TURN_END, agentId: 'sub-1' })
  await w.clock.advance(1)
  expect(w.suggested).toEqual([])
  await $.turn.complete(TURN_END)
  await w.clock.advance(1)
  expect(w.suggested).toEqual(['/todo approve'])
})

test('/todo arguments autocomplete ahead of the rows beneath; other drafts are left alone', async ($, on) => {
  await start($, on)
  const rows = await autocomplete($, { text: '/todo a', cursor: 7, token: 'a', start: 6 })
  expect(rows.suggestions.map(r => r.text)).toEqual(['approve', 'approval ', 'engine-row'])
  const other = await autocomplete($, { text: 'fix a', cursor: 5, token: 'a', start: 4 })
  expect(other.suggestions.map(r => r.text)).toEqual(['engine-row'])
  expect((await autocomplete($, { text: '/to', cursor: 3, token: '/to', start: 0 })).suggestions.map(r => r.text)).toEqual(['engine-row'])
  await $.tool.call(SET)
  expect((await autocomplete($, { text: '/to', cursor: 3, token: '/to', start: 0 })).suggestions.map(r => r.text)).toEqual(['/todo approve', 'engine-row'])
})

test('a suggestion the box refuses while the turn winds down is tried once more', async ($, on) => {
  on('turn.complete', async () => ({ text: '' }))
  const w = await start($, on)
  await $.tool.call(SET)
  w.suggestRefusals = 1
  await $.turn.complete(TURN_END)
  await w.clock.advance(1)
  expect(w.suggested).toEqual([])
  await w.clock.advance(501)
  expect(w.suggested).toEqual(['/todo approve'])
  w.suggestRefusals = 5
  await $.turn.complete(TURN_END)
  await w.clock.advance(2000)
  expect(w.suggestRefusals).toBe(3)
})

test('/todo c copies a fresh login link without opening the browser', async ($, on) => {
  const copied: string[] = []
  on('ui.copy', async (_$, e) => {
    copied.push(e.text)

    return { value: { isCopied: true } }
  })
  const w = await start($, on)
  expect((await $.command.run(todo('c'))).text).toBe('Login link copied; it works once, within 2 minutes.')
  expect(copied).toEqual([URL])
  expect(w.commands.some(c => c[0] === 'open')).toBe(false)
})
